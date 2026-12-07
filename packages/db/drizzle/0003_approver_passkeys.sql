-- Roster schema, part 4: passkeys that approve changes.
--
-- A person who registers a passkey approves every change on Roster's approval
-- page, with that passkey, and nowhere else: not with their API token, not
-- with a remembered browser, and not in their assistant's prompt. An assistant
-- that can read the API token (it sits in the client's configuration) could
-- otherwise approve its own changes. See docs/how-it-works.md.
--
-- WHAT IS STORED. A passkey's PUBLIC key and its id, never a secret: the
-- private key stays on the person's device. `sign_count` is the authenticator's
-- use counter, kept to notice a cloned authenticator. `enrollment_id` is the id
-- of the one-time link the passkey was registered with, unique so that a link
-- registers one passkey and is spent, even after the passkey is removed.
--
-- NOTHING IS DELETED. Removing a passkey sets `removed_at`, as disconnecting
-- an account sets `deleted_at`: the gateway's role has no DELETE anywhere.
--
-- HOW TO APPLY. `roster migrate` applies every file in this directory in name
-- order, on every start, so this runs after 0002_account_write_mode_trusted.sql.
-- By hand:
--
--   psql "$ADMIN_DATABASE_URL" --single-transaction -v ON_ERROR_STOP=1 \
--     -f packages/db/drizzle/0003_approver_passkeys.sql
--
-- SAFE TO RE-RUN. Every statement is IF NOT EXISTS or guarded, and the policy
-- is created only when missing, never dropped and recreated (see NO WINDOW
-- WITHOUT POLICIES in 0000_init.sql).
--
-- LOCK ORDER. This file touches `approver_passkeys` only. The gateway writes a
-- passkey and its audit row in one transaction (approver_passkeys, then
-- audit_log), and nothing here locks audit_log, so the two cannot deadlock.
--
-- ROLLBACK. Older Roster images do not read this table. Going back to one
-- turns passkey approval off for everyone: their changes are approved in the
-- prompt or with the API token again. The table can stay.
SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "approver_passkeys" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "owner_id" uuid NOT NULL,
  -- base64url, as the browser reports it.
  "credential_id" text NOT NULL,
  -- base64url of the COSE public key.
  "public_key" text NOT NULL,
  "sign_count" bigint DEFAULT 0 NOT NULL,
  "transports" text[] DEFAULT '{}'::text[] NOT NULL,
  "label" text NOT NULL,
  "enrollment_id" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_used_at" timestamp with time zone,
  "removed_at" timestamp with time zone,
  CONSTRAINT "approver_passkeys_sign_count_ck" CHECK ("sign_count" >= 0),
  CONSTRAINT "approver_passkeys_label_ck" CHECK (char_length("label") BETWEEN 1 AND 60)
);

CREATE UNIQUE INDEX IF NOT EXISTS "approver_passkeys_credential_uq"
  ON "approver_passkeys" ("credential_id");
CREATE UNIQUE INDEX IF NOT EXISTS "approver_passkeys_enrollment_uq"
  ON "approver_passkeys" ("enrollment_id");
-- Asked before every change, so it must be cheap: "does this person have a
-- live passkey?"
CREATE INDEX IF NOT EXISTS "approver_passkeys_owner_idx"
  ON "approver_passkeys" ("owner_id")
  WHERE "removed_at" IS NULL;

-- The gateway only. Token refresh has no business here. No DELETE, as on
-- every other table.
GRANT SELECT, INSERT, UPDATE ON "approver_passkeys" TO roster_app;

-- Hosted Postgres with a built-in REST API: 0000_init.sql revokes the API
-- roles' default privileges for the role that runs migrations. Restated for
-- this table in case a different role ran 0000.
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON "approver_passkeys" FROM %I', r);
    END IF;
  END LOOP;
END
$$;

-- Per-owner row-level security, exactly as on connected_accounts: a query that
-- forgets its owner sees no rows, and nobody can insert or update a row in
-- another person's name. FORCE so the table's owner is held to it too.
ALTER TABLE "approver_passkeys" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "approver_passkeys" FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'approver_passkeys'
      AND policyname = 'roster_app_tenant'
  ) THEN
    CREATE POLICY roster_app_tenant ON public.approver_passkeys FOR ALL TO roster_app
      USING (owner_id = NULLIF(current_setting('roster.owner_id', true), '')::uuid)
      WITH CHECK (owner_id = NULLIF(current_setting('roster.owner_id', true), '')::uuid);
  END IF;
END
$$;

-- Roster schema.
--
-- Four tables, two database roles, and row-level security that keeps one
-- owner's accounts invisible to another even when application code forgets to
-- ask for that.
--
--   connected_accounts   one row per connected provider account. Tokens are
--                        stored as envelope-encrypted ciphertext, never
--                        plaintext.
--   oauth_clients        OAuth clients Roster registered for ITSELF with a
--                        provider, so a restart reuses them.
--   token_refresh_log    one row per token refresh attempt.
--   audit_log            who did what, to which account.
--
-- HOW TO APPLY. `roster migrate` does it, as the database owner, atomically,
-- and is what Docker Compose runs on every start. By hand, the equivalent is:
--
--   psql "$ADMIN_DATABASE_URL" --single-transaction -v ON_ERROR_STOP=1 \
--     -f packages/db/drizzle/0000_init.sql
--
-- `--single-transaction` is not optional advice. Without it psql commits each
-- statement separately, so a failure halfway leaves the schema half-applied —
-- and here that could mean row-level security enabled on a table whose policies
-- do not exist yet, which is deny-all rather than "the old behaviour".
--
-- SAFE TO RE-RUN. Every statement is written to be applied again over a schema
-- that already has it, including while the gateway is serving. Two things make
-- that true, and both are easy to break when editing this file:
--
--  1. LOCK ORDER. The gateway inserts a connected account and writes its audit
--     row in the SAME transaction (deliberately — an audit entry that can fail
--     independently of the thing it audits is a log with holes exactly where
--     something went wrong). So it holds `connected_accounts`, then wants
--     `audit_log`. This file must therefore take `connected_accounts` FIRST and
--     keep it, before touching `audit_log`. Taken the other way round, the two
--     deadlock, and the migration is the process Postgres kills. Note that
--     `CREATE INDEX IF NOT EXISTS` takes a lock on its table even when the
--     index already exists, so the audit_log index counts as "touching".
--
--  2. NO WINDOW WITHOUT POLICIES. A table with row-level security enabled and
--     no policy denies everything. Policies are therefore created only when
--     missing and never dropped-then-recreated, so a re-run cannot briefly
--     change what a concurrent transaction is allowed to see.
--
-- `lock_timeout` matters as much as the ordering. `ALTER TABLE` needs ACCESS
-- EXCLUSIVE, and a lock REQUEST queues ahead of every later reader — so a
-- migration waiting behind one long transaction does not merely wait, it stalls
-- traffic on the busiest table Roster has. Failing after five seconds turns a
-- silent stall into a migration that says what happened and can be retried.
SET lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- connected_accounts
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "connected_accounts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "owner_id" uuid NOT NULL,
  "provider" text NOT NULL,
  "alias" text NOT NULL,
  "provider_account_id" text NOT NULL,
  "account_email" text,
  "scopes" text[] NOT NULL DEFAULT '{}',
  "profile" text,
  "enc_refresh_token" text,
  "enc_access_token" text,
  "kms_key_version" text NOT NULL,
  "token_version" integer NOT NULL DEFAULT 1,
  "token_expires_at" timestamptz,
  "refresh_token_expires_at" timestamptz,
  "next_refresh_due_at" timestamptz,
  "last_refreshed_at" timestamptz,
  "last_refresh_error" text,
  "refresh_lease_until" timestamptz,
  "refresh_lease_owner" text,
  "status" text NOT NULL DEFAULT 'active',
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "deleted_at" timestamptz
);

-- Taken here and held to the end of the transaction: see LOCK ORDER above.
-- Everything below this line may touch `audit_log` safely because of it.
--
-- Inside a DO block because a bare LOCK TABLE is an error outside a transaction
-- block, and this file must also apply statement by statement — which is how
-- plain `psql -f` and the Postgres image's init directory run it. In that mode
-- the lock is released when this block ends, which is harmless: with no lock
-- held across statements there is no cycle to prevent.
DO $$
BEGIN
  LOCK TABLE public.connected_accounts IN ACCESS EXCLUSIVE MODE;
END
$$;

-- Every index is PARTIAL over live rows. Disconnect is a soft delete, so an
-- alias must become reusable the moment its row is marked deleted; a plain
-- unique index would hold the alias hostage to a row nobody can see.
CREATE UNIQUE INDEX IF NOT EXISTS "connected_accounts_owner_provider_alias_uq"
  ON "connected_accounts" ("owner_id","provider","alias") WHERE "deleted_at" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "connected_accounts_owner_provider_acct_uq"
  ON "connected_accounts" ("owner_id","provider","provider_account_id") WHERE "deleted_at" IS NULL;
CREATE INDEX IF NOT EXISTS "connected_accounts_owner_idx"
  ON "connected_accounts" ("owner_id") WHERE "deleted_at" IS NULL;
CREATE INDEX IF NOT EXISTS "connected_accounts_due_idx"
  ON "connected_accounts" ("next_refresh_due_at")
  WHERE "status" IN ('active','expiring') AND "deleted_at" IS NULL;

-- ---------------------------------------------------------------------------
-- oauth_clients
-- ---------------------------------------------------------------------------
--
-- Clients Roster registered for ITSELF against a provider (RFC 7591), so a
-- restart reuses the existing registration instead of littering the provider
-- with a new client every boot. One row per (provider, redirect_uri): the
-- redirect is part of the registration, so a different callback URL is a
-- genuinely different client, not a conflict.
--
-- client_secret is stored encrypted and is normally absent: dynamic registration
-- issues PUBLIC clients (token_endpoint_auth_method "none") that rely on PKCE.
CREATE TABLE IF NOT EXISTS "oauth_clients" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "provider" text NOT NULL,
  "issuer" text NOT NULL,
  "client_id" text NOT NULL,
  "enc_client_secret" text,
  "kms_key_version" text,
  "redirect_uri" text NOT NULL,
  "scopes" text[] NOT NULL DEFAULT '{}',
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "oauth_clients_provider_redirect_uq"
  ON "oauth_clients" ("provider","redirect_uri");

-- ---------------------------------------------------------------------------
-- token_refresh_log
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "token_refresh_log" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "connected_account_id" uuid NOT NULL,
  "attempted_at" timestamptz NOT NULL DEFAULT now(),
  "outcome" text NOT NULL,
  "error_code" text,
  "triggered_by" text NOT NULL
);

-- ---------------------------------------------------------------------------
-- audit_log — who did what, to which account.
-- ---------------------------------------------------------------------------
--
-- Owner-scoped like the accounts it describes, so it sits behind the same
-- per-owner policy. Written in the SAME transaction as the change it records.
--
-- Deliberately carries no token, ciphertext or argument values — only what was
-- done and to which account. An audit trail is a log, and logs get shipped,
-- indexed and read by people who should never see a credential.
CREATE TABLE IF NOT EXISTS "audit_log" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "owner_id" uuid NOT NULL,
  "action" text NOT NULL,
  "provider" text,
  "alias" text,
  "connected_account_id" uuid,
  -- Non-secret context only (e.g. {"revoked": true}). Never arguments.
  "detail" jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "audit_log_owner_created_idx"
  ON "audit_log" ("owner_id", "created_at" DESC);

-- ---------------------------------------------------------------------------
-- Roles — least privilege.
-- ---------------------------------------------------------------------------
--
-- The application must not connect as the database owner: a SQL-injection bug
-- or a stray statement in application code could then drop the table holding
-- every stored credential. Nothing in the application needs that authority.
--
-- Two roles, granted only what each actually does:
--
--   roster_app        the gateway. Reads and writes accounts, registers OAuth
--                     clients. Never deletes.
--   roster_refresher  token refresh. Reads accounts, updates tokens and leases,
--                     writes its own log. Never creates an account and never
--                     deletes one.
--
-- DELETE is granted to NEITHER, deliberately. Disconnect is a soft delete
-- (`deleted_at` plus nulled ciphertext), so the application has no legitimate
-- use for it, and withholding it means no bug or injection can destroy the
-- audit trail — only hide a row from queries.
--
-- Roles are created NOLOGIN with no password: credentials are set per
-- deployment, out of version control.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'roster_app') THEN
    CREATE ROLE roster_app NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'roster_refresher') THEN
    CREATE ROLE roster_refresher NOLOGIN;
  END IF;
END
$$;

-- Default since PG15, restated because a database created earlier still lets
-- any role create objects in `public`.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO roster_app, roster_refresher;

-- The gateway.
GRANT SELECT, INSERT, UPDATE ON "connected_accounts" TO roster_app;
GRANT SELECT, INSERT, UPDATE ON "oauth_clients"      TO roster_app;
-- No UPDATE on the audit log, matching the missing DELETE everywhere else: an
-- audit row the application can rewrite is not evidence of anything.
GRANT SELECT, INSERT         ON "audit_log"          TO roster_app;

-- Token refresh. No INSERT on connected_accounts: it maintains existing
-- accounts and has no business creating one.
GRANT SELECT, UPDATE ON "connected_accounts" TO roster_refresher;
GRANT SELECT         ON "oauth_clients"      TO roster_refresher;
GRANT SELECT, INSERT ON "token_refresh_log"  TO roster_refresher;
GRANT SELECT, INSERT ON "audit_log"          TO roster_refresher;

-- Future tables must be granted explicitly. Inheriting privileges by default is
-- how a role quietly regains everything it was separated from.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM roster_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM roster_refresher;

-- ---------------------------------------------------------------------------
-- Hosted Postgres with a built-in REST API (Supabase and similar).
-- ---------------------------------------------------------------------------
--
-- Some hosted Postgres services expose every table in `public` through an
-- auto-generated REST API, served under roles named `anon` and `authenticated`
-- that are granted SELECT, INSERT, UPDATE, DELETE and TRUNCATE on new tables by
-- default. On such a service the anonymous API role would hold more privilege
-- over `connected_accounts` than the gateway does.
--
-- Roster's tables are reached only by the gateway over a direct Postgres
-- connection and must not be exposed by any REST API, so those grants are
-- removed rather than merely fenced.
--
-- Guarded on the roles EXISTING, because they belong to those services and not
-- to Postgres: on a plain database this block does nothing.
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', r);

      -- Without this the defaults re-grant everything on the next CREATE
      -- TABLE, so the hole reopens on whichever migration comes after this
      -- one. Default privileges are recorded per creating role: `current_user`
      -- is the role running this migration and therefore the one that will
      -- create those future tables.
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON TABLES FROM %I',
        current_user, r);
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I',
        current_user, r);
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I',
        current_user, r);
    END IF;
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- Row-level security.
-- ---------------------------------------------------------------------------
--
-- Enabled on every table. With RLS on and no policy naming a role, that role is
-- denied even if a stray GRANT or a default privilege hands it access again.
ALTER TABLE "connected_accounts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audit_log"          ENABLE ROW LEVEL SECURITY;
ALTER TABLE "oauth_clients"      ENABLE ROW LEVEL SECURITY;
ALTER TABLE "token_refresh_log"  ENABLE ROW LEVEL SECURITY;

-- Per-owner policies on the two tables that hold owner data.
--
-- The application passes `WHERE owner_id = …` on every query. That is not
-- enough on its own: one forgotten clause would be a cross-owner credential
-- leak with nothing behind it. These policies make the database the backstop —
-- a query that forgets returns that owner's rows only, instead of everyone's.
--
-- HOW THE OWNER IS CARRIED. `roster.owner_id` is a per-transaction setting,
-- written with `set_config(..., is_local => true)` immediately after BEGIN. It
-- must be transaction-local: behind a transaction-mode connection pooler, a
-- session-level setting would outlive the request and be inherited by the next
-- owner to borrow that connection.
--
-- FAILS CLOSED. `current_setting('roster.owner_id', true)` returns NULL when
-- nothing set it, so the predicate is NULL and no row matches. A query that
-- forgets the setting entirely sees an empty table rather than everything.
-- `NULLIF(..., '')` is there because an empty string would otherwise reach
-- `::uuid` and raise, turning a fail-closed miss into a server error.
--
-- TOKEN REFRESH IS DIFFERENT, deliberately. It sweeps every owner by design, so
-- `roster_refresher` keeps a permissive policy. Its isolation is the grant list
-- above (no INSERT, no DELETE, cannot register a client), not a row predicate.
--
-- NONE OF THIS APPLIES TO A SUPERUSER. Postgres exempts one from RLS
-- unconditionally. The table OWNER would be exempt too, which is why both
-- tables are declared FORCE ROW LEVEL SECURITY — that closes the case where
-- whoever runs the migration is also whoever serves traffic. The gateway
-- reports at startup whether its role is actually subject to these policies.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['connected_accounts', 'audit_log'] LOOP
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);

    -- CREATE POLICY has no IF NOT EXISTS, hence the guards. See NO WINDOW
    -- WITHOUT POLICIES at the top of this file before changing them.
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = t AND policyname = 'roster_app_tenant'
    ) THEN
      -- WITH CHECK as well as USING. Without it the policy would filter reads
      -- while letting the app INSERT or UPDATE a row belonging to somebody
      -- else — write-only cross-owner access, which is the harder half to
      -- notice.
      EXECUTE format(
        'CREATE POLICY roster_app_tenant ON public.%I FOR ALL TO roster_app '
        'USING (owner_id = NULLIF(current_setting(''roster.owner_id'', true), '''')::uuid) '
        'WITH CHECK (owner_id = NULLIF(current_setting(''roster.owner_id'', true), '''')::uuid)',
        t
      );
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = t AND policyname = 'roster_refresher_sweep'
    ) THEN
      EXECUTE format(
        'CREATE POLICY roster_refresher_sweep ON public.%I FOR ALL TO roster_refresher '
        'USING (true) WITH CHECK (true)',
        t
      );
    END IF;
  END LOOP;
END
$$;

-- The other two tables have no owner_id and are not owner data: `oauth_clients`
-- holds Roster's own registrations, and `token_refresh_log` is keyed by account
-- rather than owner. Inventing an owner predicate for them would be a policy
-- that reads as protection while dividing nothing, so they get a plain
-- "the two service roles, and nobody else" policy.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['oauth_clients', 'token_refresh_log'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = t AND policyname = 'roster_service_roles'
    ) THEN
      EXECUTE format(
        'CREATE POLICY roster_service_roles ON public.%I FOR ALL TO roster_app, roster_refresher '
        'USING (true) WITH CHECK (true)', t
      );
    END IF;
  END LOOP;
END
$$;

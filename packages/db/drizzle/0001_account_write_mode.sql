-- Roster schema, part 2: what Roster may do on each connected account.
--
--   write_mode   'ask'        every write asks the person first (the behaviour
--                             every account had before this column existed)
--                'read-only'  every write is refused, with no prompt
--
-- The model never chooses the mode. It is set with `roster_set_account_mode`,
-- which goes through the same write prompt as any other change.
--
-- HOW TO APPLY. `roster migrate` applies every file in this directory in name
-- order, so this one runs after 0000_init.sql. By hand:
--
--   psql "$ADMIN_DATABASE_URL" --single-transaction -v ON_ERROR_STOP=1 \
--     -f packages/db/drizzle/0001_account_write_mode.sql
--
-- SAFE TO RE-RUN. `ADD COLUMN IF NOT EXISTS` skips the whole clause, check
-- constraint included, once the column exists. Adding a column with a constant
-- default does not rewrite the table (Postgres 11 and later), so existing rows
-- read 'ask' at once.
--
-- LOCK ORDER. This file touches `connected_accounts` only, so it cannot form a
-- cycle with the gateway's connected_accounts-then-audit_log transactions (see
-- 0000_init.sql). The table grants are table-wide, so both service roles can
-- read and update the new column without a new GRANT.
SET lock_timeout = '5s';

ALTER TABLE "connected_accounts"
  ADD COLUMN IF NOT EXISTS "write_mode" text NOT NULL DEFAULT 'ask'
  CONSTRAINT "connected_accounts_write_mode_ck" CHECK ("write_mode" IN ('ask', 'read-only'));

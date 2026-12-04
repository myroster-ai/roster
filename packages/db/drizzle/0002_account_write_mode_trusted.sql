-- Roster schema, part 3: a third write mode, 'trusted'.
--
--   write_mode   'ask'        every write asks the person first (the default)
--                'read-only'  every write is refused, with no prompt
--                'trusted'    the account's own write tools run without asking;
--                             roster_call and the account tools still ask
--
-- Like the other modes, 'trusted' is set only with `roster_set_account_mode`,
-- which always asks the person. Existing accounts keep their mode.
--
-- HOW TO APPLY. `roster migrate` applies every file in this directory in name
-- order, on every start, so this runs after 0001_account_write_mode.sql. By hand:
--
--   psql "$ADMIN_DATABASE_URL" --single-transaction -v ON_ERROR_STOP=1 \
--     -f packages/db/drizzle/0002_account_write_mode_trusted.sql
--
-- SAFE TO RE-RUN, AND CHEAP TO. The check constraint is replaced only while its
-- definition does not yet allow 'trusted', so a start after the first one reads
-- the catalogue and changes nothing. Replacing it takes a brief exclusive lock
-- and checks every row once; every existing value is still allowed.
--
-- ROLLBACK. Older Roster images do not know 'trusted'. Before going back to one,
-- set those accounts to 'ask' (UPDATE connected_accounts SET write_mode = 'ask'
-- WHERE write_mode = 'trusted'); 0001's constraint is not restored, and an older
-- image still reads 'ask' and 'read-only' as before.
SET lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'connected_accounts'::regclass
      AND conname = 'connected_accounts_write_mode_ck'
      AND pg_get_constraintdef(oid) LIKE '%trusted%'
  ) THEN
    ALTER TABLE "connected_accounts" DROP CONSTRAINT IF EXISTS "connected_accounts_write_mode_ck";
    ALTER TABLE "connected_accounts"
      ADD CONSTRAINT "connected_accounts_write_mode_ck"
      CHECK ("write_mode" IN ('ask', 'read-only', 'trusted'));
  END IF;
END $$;

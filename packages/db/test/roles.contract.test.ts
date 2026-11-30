/**
 * Least-privilege database roles.
 *
 * A grant that is written but not enforced looks identical to one that works,
 * so these assert the REFUSALS against a real Postgres — the only place a
 * privilege boundary exists. An in-memory double cannot have one.
 *
 * `SET ROLE` is what makes this testable: a superuser that assumes a
 * non-superuser role is subject to that role's privileges, so the same
 * connection can check each boundary without provisioning logins.
 *
 * Runs only when ROSTER_TEST_DATABASE_URL is set (CI always sets it):
 *
 *   docker run --rm -d -p 55432:5432 -e POSTGRES_PASSWORD=roster \
 *     -e POSTGRES_DB=roster --name roster-test-pg postgres:16
 *   ROSTER_TEST_DATABASE_URL=postgres://postgres:roster@127.0.0.1:55432/roster \
 *     pnpm vitest run packages/db
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';

const PG_URL = process.env.ROSTER_TEST_DATABASE_URL;
const OWNER = '11111111-1111-4111-8111-111111111111';

const suite = PG_URL ? describe : describe.skip;
if (!PG_URL) {
  // eslint-disable-next-line no-console
  console.warn('[contract] ROSTER_TEST_DATABASE_URL unset — database roles NOT verified');
}

suite('database roles', () => {
  let sql: postgres.Sql;

  beforeAll(async () => {
    sql = postgres(PG_URL as string, { prepare: false, max: 2 });
  });

  afterAll(async () => {
    await sql?.end();
  });

  /**
   * Raised when the connection cannot assume the role at all — a different
   * failure from the statement being refused, and one that must never be
   * mistaken for it. See `refused`.
   */
  class RoleAssumptionError extends Error {
    constructor(role: string, cause: unknown) {
      const why = cause instanceof Error ? cause.message : String(cause);
      super(
        `Could not SET ROLE ${role}: ${why}. The privilege assertions never ran. ` +
          `Grant membership to the connecting user (PG16+ creates roles with SET FALSE, ` +
          `so a CREATEROLE creator can administer them but not assume them):\n` +
          `  GRANT ${role} TO current_user WITH SET TRUE;`,
      );
      this.name = 'RoleAssumptionError';
    }
  }

  /** Run `fn` with the connection's privileges reduced to `role`. */
  async function asRole<T>(
    role: string,
    fn: (tx: postgres.TransactionSql) => Promise<T>,
  ): Promise<T> {
    return sql.begin(async (tx) => {
      try {
        await tx.unsafe(`SET LOCAL ROLE ${role}`);
      } catch (err) {
        throw new RoleAssumptionError(role, err);
      }
      return fn(tx);
    }) as Promise<T>;
  }

  /**
   * Assert a statement is refused, and return the refusal message.
   *
   * The re-throw is the point. Postgres answers a failed `SET ROLE` with
   * "permission denied to set role ...", which matches the same
   * /permission denied/i the callers assert on — so an earlier version of this
   * helper reported every refusal test as passing on a database where the role
   * could not be assumed at all, having attempted none of the DELETEs or DROPs
   * it claimed to verify. That is not hypothetical: it happened against
   * Supabase, whose `postgres` is not a superuser, while CI stayed green
   * because its `postgres` is. A test that cannot run must fail, not pass.
   */
  async function refused(role: string, statement: string): Promise<string> {
    try {
      await asRole(role, (tx) => tx.unsafe(statement));
    } catch (err) {
      if (err instanceof RoleAssumptionError) throw err;
      return err instanceof Error ? err.message : String(err);
    }
    throw new Error(`Expected "${statement}" to be refused for ${role}, but it succeeded`);
  }

  describe('roster_app (the gateway)', () => {
    it('can do its job', async () => {
      await asRole('roster_app', async (tx) => {
        await tx`SELECT id FROM connected_accounts LIMIT 1`;
        await tx`SELECT client_id FROM oauth_clients LIMIT 1`;
      });
    });

    it('CANNOT delete an account row', async () => {
      // Disconnect is a soft delete, so the application never needs DELETE.
      // Withholding it means no bug or injection can destroy the audit trail.
      const msg = await refused('roster_app', 'DELETE FROM connected_accounts');
      expect(msg).toMatch(/permission denied/i);
    });

    it('CANNOT drop the table holding every credential', async () => {
      const msg = await refused('roster_app', 'DROP TABLE connected_accounts');
      expect(msg).toMatch(/must be owner|permission denied/i);
    });

    it('CANNOT create objects in the schema', async () => {
      const msg = await refused('roster_app', 'CREATE TABLE roster_app_probe (id int)');
      expect(msg).toMatch(/permission denied/i);
    });

    it('CANNOT write the refresher log', async () => {
      const msg = await refused(
        'roster_app',
        `INSERT INTO token_refresh_log (connected_account_id) VALUES ('${OWNER}')`,
      );
      expect(msg).toMatch(/permission denied/i);
    });
  });

  describe('roster_refresher (the scheduler)', () => {
    it('can do its job', async () => {
      await asRole('roster_refresher', async (tx) => {
        await tx`SELECT id, next_refresh_due_at FROM connected_accounts LIMIT 1`;
        await tx`SELECT client_id FROM oauth_clients LIMIT 1`;
      });
    });

    it('CANNOT create an account', async () => {
      // It maintains existing accounts. A refresher that can mint one is a
      // refresher that can attach a credential to an owner.
      const msg = await refused(
        'roster_refresher',
        `INSERT INTO connected_accounts
           (owner_id, provider, alias, provider_account_id, kms_key_version)
         VALUES ('${OWNER}', 'linear', 'x', 'acct', 'local:v1')`,
      );
      expect(msg).toMatch(/permission denied/i);
    });

    it('CANNOT delete an account', async () => {
      const msg = await refused('roster_refresher', 'DELETE FROM connected_accounts');
      expect(msg).toMatch(/permission denied/i);
    });

    it('CANNOT register an OAuth client', async () => {
      const msg = await refused(
        'roster_refresher',
        `INSERT INTO oauth_clients (provider, issuer, client_id, redirect_uri)
         VALUES ('linear', 'https://x', 'cid', 'https://cb')`,
      );
      expect(msg).toMatch(/permission denied/i);
    });
  });

  it('grants neither role DELETE on any table', async () => {
    // Asserted from the catalog rather than by trying every table, so a table
    // added later without an explicit grant cannot quietly acquire one.
    const rows = await sql`
      SELECT grantee, table_name
      FROM information_schema.role_table_grants
      WHERE grantee IN ('roster_app', 'roster_refresher')
        AND privilege_type = 'DELETE'`;
    expect(rows).toHaveLength(0);
  });

  it('grants neither role TRUNCATE on any table', async () => {
    const rows = await sql`
      SELECT grantee, table_name
      FROM information_schema.role_table_grants
      WHERE grantee IN ('roster_app', 'roster_refresher')
        AND privilege_type = 'TRUNCATE'`;
    expect(rows).toHaveLength(0);
  });

  it('leaves neither role a superuser or able to create roles', async () => {
    const rows = await sql`
      SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls
      FROM pg_roles WHERE rolname IN ('roster_app', 'roster_refresher')`;
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.rolsuper).toBe(false);
      expect(r.rolcreaterole).toBe(false);
      expect(r.rolcreatedb).toBe(false);
      // Matters the moment RLS lands: a role that bypasses it makes the
      // policies decorative.
      expect(r.rolbypassrls).toBe(false);
    }
  });
});

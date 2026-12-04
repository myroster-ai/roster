/**
 * The schema step against a real Postgres.
 *
 * Two claims in src/migrate.ts are only true if the database agrees: that a
 * schema file which fails halfway leaves nothing behind, and that a service
 * role can log in with the password it was given while the password itself
 * never reached the server.
 *
 * Runs only when ROSTER_TEST_DATABASE_URL is set (CI always sets it). The role
 * checks also need ROSTER_TEST_ALLOW_CREATE_ROLE=1, because they change a real
 * role; whatever that role had before is put back afterwards.
 */

import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { applySchema, setServiceRolePassword } from '../src/migrate';
import { openAdminConnection } from '../src/client';

const PG_URL = process.env.ROSTER_TEST_DATABASE_URL;
const ALLOW_ROLE_CHANGES = process.env.ROSTER_TEST_ALLOW_CREATE_ROLE === '1';

if (!PG_URL) {
  if (process.env.CI) {
    throw new Error(
      'ROSTER_TEST_DATABASE_URL is unset in CI. The schema-step suite would skip and ' +
        'still pass, leaving `roster migrate` unverified against a real database.',
    );
  }
  // eslint-disable-next-line no-console
  console.warn('[contract] ROSTER_TEST_DATABASE_URL unset — the schema step is NOT verified');
}
if (PG_URL && !ALLOW_ROLE_CHANGES && process.env.CI) {
  throw new Error(
    'ROSTER_TEST_ALLOW_CREATE_ROLE is unset in CI. The service-role login checks would ' +
      'skip and still pass.',
  );
}

const suite = PG_URL ? describe : describe.skip;
const roleSuite = PG_URL && ALLOW_ROLE_CHANGES ? describe : describe.skip;

suite('applySchema against Postgres', () => {
  let admin: ReturnType<typeof openAdminConnection>;
  const probe = `migrate_probe_${randomBytes(4).toString('hex')}`;

  beforeAll(() => {
    admin = openAdminConnection(PG_URL as string);
  });

  afterAll(async () => {
    await admin?.unsafe(`DROP TABLE IF EXISTS ${probe}`);
    await admin?.end();
  });

  const exists = async (table: string): Promise<boolean> => {
    const rows = (await admin.unsafe('SELECT to_regclass($1) AS oid', [`public.${table}`])) as {
      oid: string | null;
    }[];
    return rows[0]?.oid != null;
  };

  it('leaves nothing behind when a file fails halfway', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roster-schema-'));
    writeFileSync(join(dir, '0000_probe.sql'), `CREATE TABLE ${probe} (id int);\nSELECT 1/0;\n`);

    await expect(applySchema(admin, dir)).rejects.toThrow(/division by zero/);
    // The CREATE TABLE ran, and was rolled back with the statement after it.
    expect(await exists(probe)).toBe(false);
  });

  it('does not keep the schema lock after a failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roster-schema-'));
    writeFileSync(join(dir, '0000_probe.sql'), 'SELECT 1/0;\n');
    await applySchema(admin, dir).catch(() => undefined);

    const rows = (await admin.unsafe(
      `SELECT count(*)::int AS held FROM pg_locks
        WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
    )) as { held: number }[];
    // A lock still held here would block every later schema run until this
    // connection closed.
    expect(rows[0]?.held).toBe(0);
  });

  it('applies a file that succeeds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roster-schema-'));
    writeFileSync(join(dir, '0000_probe.sql'), `CREATE TABLE IF NOT EXISTS ${probe} (id int);\n`);
    expect(await applySchema(admin, dir)).toEqual(['0000_probe.sql']);
    expect(await exists(probe)).toBe(true);
  });
});

suite('0002_account_write_mode_trusted.sql against Postgres', () => {
  // Run in a schema of its own, on a table shaped like connected_accounts was
  // after 0001, so the real tables (and the other suites using them) are never
  // touched. The migration names the table unqualified, as every file here does,
  // so the search path decides which table it changes.
  let admin: ReturnType<typeof openAdminConnection>;
  const schema = `wm_probe_${randomBytes(4).toString('hex')}`;
  const file = readFileSync(
    resolve(import.meta.dirname, '../drizzle/0002_account_write_mode_trusted.sql'),
    'utf8',
  );
  const run = () => admin.unsafe(`SET search_path TO ${schema};\n${file}`);
  const check = async () => {
    const rows = (await admin.unsafe(
      `SELECT oid, pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = '${schema}.connected_accounts'::regclass
         AND conname = 'connected_accounts_write_mode_ck'`,
    )) as { oid: number; def: string }[];
    return rows[0];
  };
  const insert = (mode: string) =>
    admin.unsafe(`INSERT INTO ${schema}.connected_accounts (write_mode) VALUES ($1)`, [mode]);

  beforeAll(async () => {
    admin = openAdminConnection(PG_URL as string);
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    await admin.unsafe(
      `CREATE TABLE ${schema}.connected_accounts (
         write_mode text NOT NULL DEFAULT 'ask'
         CONSTRAINT connected_accounts_write_mode_ck CHECK (write_mode IN ('ask', 'read-only'))
       )`,
    );
    await insert('read-only');
  });

  afterAll(async () => {
    await admin?.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.unsafe('RESET search_path');
    await admin?.end();
  });

  it('allows trusted afterwards, keeps the existing rows, and still refuses anything else', async () => {
    await expect(insert('trusted')).rejects.toThrow(/write_mode_ck/);
    await run();
    expect((await check())?.def).toContain('trusted');
    await insert('trusted');
    await expect(insert('allow')).rejects.toThrow(/write_mode_ck/);
    const rows = (await admin.unsafe(
      `SELECT write_mode FROM ${schema}.connected_accounts ORDER BY write_mode`,
    )) as { write_mode: string }[];
    expect(rows.map((r) => r.write_mode)).toEqual(['read-only', 'trusted']);
  });

  it('changes nothing when run again, as it is on every start', async () => {
    const before = await check();
    await run();
    expect(await check()).toEqual(before);
  });
});

roleSuite('setServiceRolePassword against Postgres', () => {
  let admin: ReturnType<typeof openAdminConnection>;
  /** What roster_app had before this suite, so it can be put back exactly. */
  let before: { rolcanlogin: boolean; rolpassword: string | null } | undefined;
  const password = randomBytes(24).toString('hex');

  const loginAs = async (role: string, pw: string): Promise<string> => {
    const url = new URL(PG_URL as string);
    url.username = role;
    url.password = pw;
    const sql = postgres(url.toString(), {
      max: 1,
      prepare: false,
      connect_timeout: 5,
      onnotice: () => {},
    });
    try {
      const rows = await sql`SELECT current_user AS who`;
      return rows[0]?.who as string;
    } finally {
      await sql.end({ timeout: 2 });
    }
  };

  beforeAll(async () => {
    admin = openAdminConnection(PG_URL as string);
    const rows = (await admin.unsafe(
      `SELECT rolcanlogin, rolpassword FROM pg_authid WHERE rolname = 'roster_app'`,
    )) as { rolcanlogin: boolean; rolpassword: string | null }[];
    before = rows[0];
    if (!before) throw new Error('roster_app does not exist: the schema was not applied');
    await setServiceRolePassword(admin, 'roster_app', password);
  });

  afterAll(async () => {
    if (admin && before) {
      // Restored from the stored verifier, never from a plaintext, so this
      // works whatever the role's password was.
      const login = before.rolcanlogin ? 'LOGIN' : 'NOLOGIN';
      const stored = before.rolpassword;
      if (stored !== null && !/^[A-Za-z0-9+/=$:-]+$/.test(stored)) {
        throw new Error('roster_app had a stored password this test cannot safely restore');
      }
      const pw = stored === null ? 'NULL' : `'${stored}'`;
      await admin.unsafe(`ALTER ROLE roster_app WITH ${login} PASSWORD ${pw}`);
    }
    await admin?.end();
  });

  it('lets the role log in', async () => {
    const rows = (await admin.unsafe(
      `SELECT rolcanlogin FROM pg_authid WHERE rolname = 'roster_app'`,
    )) as { rolcanlogin: boolean }[];
    expect(rows[0]?.rolcanlogin).toBe(true);
    expect(await loginAs('roster_app', password)).toBe('roster_app');
  });

  it('stores a verifier, exactly as it was sent, and not the password', async () => {
    const rows = (await admin.unsafe(
      `SELECT rolpassword FROM pg_authid WHERE rolname = 'roster_app'`,
    )) as { rolpassword: string }[];
    const stored = rows[0]?.rolpassword ?? '';
    // Postgres re-hashes a plaintext but keeps a well-formed verifier as given.
    // 4096 iterations and a 16-byte salt are what this code sends.
    expect(stored).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{22}==\$/);
    expect(stored).not.toContain(password);
  });

  it('refuses the wrong password, wherever the server checks passwords', async () => {
    const refused = await loginAs('roster_app', `${password}-wrong`).then(
      () => false,
      () => true,
    );
    if (process.env.CI) {
      // CI's Postgres checks passwords on this connection. If it ever stopped,
      // the login test above would pass for any password and prove nothing.
      expect(refused).toBe(true);
    } else if (!refused) {
      // A local server set to `trust` accepts anything. Say so rather than
      // report a check that did not happen.
      // eslint-disable-next-line no-console
      console.warn('[contract] this Postgres does not check passwords (trust auth)');
    }
  });
});

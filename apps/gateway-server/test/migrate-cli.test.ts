/**
 * `roster migrate`, with the database faked.
 *
 * This is about ORDER and about what is said. A bad password must be refused
 * before anything is changed, the owner's connection must always be closed, and
 * no line of output may carry a password or a connection string. That the SQL
 * itself works is proved against a real Postgres in
 * packages/db/test/migrate.contract.test.ts.
 */

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runMigrate } from '../src/migrate-cli';
import type { Env } from '../src/deps';

const ADMIN_URL = 'postgres://owner:0wner-Pa55word-xyz@db.internal:5432/roster';
const APP_PASSWORD = 'a'.repeat(32);
const REFRESHER_PASSWORD = 'b'.repeat(32);

function schemaDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'roster-migrate-'));
  writeFileSync(join(dir, '0000_init.sql'), 'SELECT 1;');
  return dir;
}

function harness(env: Env, failOn?: RegExp) {
  const statements: string[] = [];
  const connectedTo: string[] = [];
  const log: string[] = [];
  const fail: string[] = [];
  let ended = 0;
  const run = () =>
    runMigrate({
      env,
      schemaDir: schemaDir(),
      log: (l) => log.push(l),
      fail: (l) => fail.push(l),
      connect: (url) => {
        connectedTo.push(url);
        return {
          unsafe: async (query: string) => {
            statements.push(query);
            if (failOn?.test(query)) throw new Error('permission denied');
            return [];
          },
          end: async () => {
            ended += 1;
          },
        };
      },
    });
  return { run, statements, connectedTo, log, fail, ended: () => ended };
}

describe('which database it runs against', () => {
  it('refuses to run with no database configured, and connects to nothing', async () => {
    const h = harness({});
    expect(await h.run()).toBe(2);
    expect(h.connectedTo).toEqual([]);
    expect(h.fail.join(' ')).toMatch(/ROSTER_MIGRATE_DATABASE_URL/);
  });

  it('uses DATABASE_URL when it is the only one set', async () => {
    const h = harness({ DATABASE_URL: ADMIN_URL });
    expect(await h.run()).toBe(0);
    expect(h.connectedTo).toEqual([ADMIN_URL]);
  });

  it('prefers the owner`s own variable over DATABASE_URL', async () => {
    // A full install sets both: DATABASE_URL is the gateway's service role,
    // which cannot create tables.
    const h = harness({
      DATABASE_URL: 'postgres://roster_app:whatever-it-is-1234@db.internal:5432/roster',
      ROSTER_MIGRATE_DATABASE_URL: ADMIN_URL,
    });
    await h.run();
    expect(h.connectedTo).toEqual([ADMIN_URL]);
  });

  it('treats a blank variable as unset', async () => {
    const h = harness({ ROSTER_MIGRATE_DATABASE_URL: '  ', DATABASE_URL: ADMIN_URL });
    await h.run();
    expect(h.connectedTo).toEqual([ADMIN_URL]);
  });
});

describe('service role passwords', () => {
  it('leaves both roles alone when no password is given, and says so', async () => {
    const h = harness({ DATABASE_URL: ADMIN_URL });
    expect(await h.run()).toBe(0);
    expect(h.statements.some((s) => s.includes('ALTER ROLE'))).toBe(false);
    expect(h.log.join('\n')).toMatch(/Role roster_app: left as it is/);
    expect(h.log.join('\n')).toMatch(/Role roster_refresher: left as it is/);
  });

  it('lets each role log in when given its password', async () => {
    const h = harness({
      DATABASE_URL: ADMIN_URL,
      ROSTER_APP_DB_PASSWORD: APP_PASSWORD,
      ROSTER_REFRESHER_DB_PASSWORD: REFRESHER_PASSWORD,
    });
    expect(await h.run()).toBe(0);
    const alters = h.statements.filter((s) => s.includes('ALTER ROLE'));
    expect(alters).toHaveLength(2);
    expect(alters[0]).toMatch(/^ALTER ROLE roster_app WITH LOGIN PASSWORD 'SCRAM-SHA-256\$/);
    expect(alters[1]).toMatch(/^ALTER ROLE roster_refresher WITH LOGIN PASSWORD 'SCRAM-SHA-256\$/);
  });

  it('sets only the role it was given a password for', async () => {
    const h = harness({ DATABASE_URL: ADMIN_URL, ROSTER_APP_DB_PASSWORD: APP_PASSWORD });
    await h.run();
    const alters = h.statements.filter((s) => s.includes('ALTER ROLE'));
    expect(alters).toHaveLength(1);
    expect(alters[0]).toContain('roster_app');
  });

  it('never sends the password itself to the database', async () => {
    // Only a one-way verifier is sent, so the password cannot turn up in the
    // server log or in pg_stat_activity.
    const h = harness({
      DATABASE_URL: ADMIN_URL,
      ROSTER_APP_DB_PASSWORD: APP_PASSWORD,
      ROSTER_REFRESHER_DB_PASSWORD: REFRESHER_PASSWORD,
    });
    await h.run();
    const sent = h.statements.join('\n');
    expect(sent).not.toContain(APP_PASSWORD);
    expect(sent).not.toContain(REFRESHER_PASSWORD);
  });

  it('applies the schema before touching the roles it creates', async () => {
    const h = harness({ DATABASE_URL: ADMIN_URL, ROSTER_APP_DB_PASSWORD: APP_PASSWORD });
    await h.run();
    const schemaAt = h.statements.indexOf('SELECT 1;');
    const alterAt = h.statements.findIndex((s) => s.includes('ALTER ROLE'));
    expect(schemaAt).toBeGreaterThan(-1);
    expect(alterAt).toBeGreaterThan(schemaAt);
  });

  it.each([
    ['too short', 'short'],
    ['a character that changes a URL', `${'a'.repeat(20)}@host`],
    ['a space', `${'a'.repeat(20)} b`],
    ['a quote', `${'a'.repeat(20)}'`],
    ['non-ASCII', `${'a'.repeat(20)}é`],
  ])('refuses a password with %s before changing anything', async (_why, password) => {
    const h = harness({ DATABASE_URL: ADMIN_URL, ROSTER_APP_DB_PASSWORD: password });
    expect(await h.run()).toBe(2);
    // Not even connected: the schema must not go in while a role is left out.
    expect(h.connectedTo).toEqual([]);
    expect(h.fail.join(' ')).toMatch(/ROSTER_APP_DB_PASSWORD must be/);
  });

  it('does not repeat a refused password back', async () => {
    const password = `${'q'.repeat(20)} oops`;
    const h = harness({ DATABASE_URL: ADMIN_URL, ROSTER_REFRESHER_DB_PASSWORD: password });
    await h.run();
    expect([...h.log, ...h.fail].join('\n')).not.toContain('qqqqqqqq');
  });
});

describe('what it says, and what it leaves behind', () => {
  it('never prints a password or a connection string', async () => {
    const h = harness({
      DATABASE_URL: ADMIN_URL,
      ROSTER_APP_DB_PASSWORD: APP_PASSWORD,
      ROSTER_REFRESHER_DB_PASSWORD: REFRESHER_PASSWORD,
    });
    await h.run();
    const everything = [...h.log, ...h.fail].join('\n');
    expect(everything).not.toContain(APP_PASSWORD);
    expect(everything).not.toContain(REFRESHER_PASSWORD);
    expect(everything).not.toContain('0wner-Pa55word-xyz');
    expect(everything).not.toContain('db.internal');
    expect(everything).not.toContain('SCRAM-SHA-256');
  });

  it('names the schema files it applied', async () => {
    const h = harness({ DATABASE_URL: ADMIN_URL });
    await h.run();
    expect(h.log.join('\n')).toMatch(/Schema: up to date \(0000_init\.sql\)/);
  });

  it('closes the owner`s connection when it succeeds', async () => {
    const h = harness({ DATABASE_URL: ADMIN_URL });
    await h.run();
    expect(h.ended()).toBe(1);
  });

  it('closes the owner`s connection when the schema fails, and reports the failure', async () => {
    const h = harness({ DATABASE_URL: ADMIN_URL }, /^SELECT 1;$/);
    await expect(h.run()).rejects.toThrow(/permission denied/);
    expect(h.ended()).toBe(1);
  });

  it('releases the schema lock when the schema fails', async () => {
    const h = harness({ DATABASE_URL: ADMIN_URL }, /^SELECT 1;$/);
    await h.run().catch(() => undefined);
    expect(h.statements.at(-1)).toMatch(/pg_advisory_unlock/);
  });

  it('closes the owner`s connection when setting a role fails', async () => {
    const h = harness(
      { DATABASE_URL: ADMIN_URL, ROSTER_APP_DB_PASSWORD: APP_PASSWORD },
      /ALTER ROLE/,
    );
    await expect(h.run()).rejects.toThrow(/permission denied/);
    expect(h.ended()).toBe(1);
  });
});

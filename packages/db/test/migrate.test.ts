/**
 * The schema step, without a database: ordering, locking, and the one piece of
 * cryptography in this package.
 *
 * What a real Postgres makes of all this is in migrate.contract.test.ts.
 */

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applySchema,
  isValidServiceRolePassword,
  scramSha256Verifier,
  setServiceRolePassword,
  type ServiceRole,
} from '../src/migrate';

function dirWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'roster-schema-'));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}

function recorder(failOn?: string) {
  const statements: string[] = [];
  return {
    statements,
    unsafe: async (query: string) => {
      statements.push(query);
      if (failOn !== undefined && query === failOn) throw new Error('boom');
      return [];
    },
  };
}

describe('applySchema', () => {
  it('applies every .sql file in filename order, inside the lock', async () => {
    const admin = recorder();
    const dir = dirWith({ '0001_b.sql': 'B', '0000_a.sql': 'A', 'notes.md': 'not sql' });
    expect(await applySchema(admin, dir)).toEqual(['0000_a.sql', '0001_b.sql']);
    expect(admin.statements).toEqual([
      'SELECT pg_advisory_lock($1)',
      'A',
      'B',
      'SELECT pg_advisory_unlock($1)',
    ]);
  });

  it('refuses a directory with no schema in it', async () => {
    // Reporting success here would mean a typo in a path "migrates" nothing
    // and the gateway then starts against an empty database.
    const admin = recorder();
    await expect(applySchema(admin, dirWith({ 'README.md': 'x' }))).rejects.toThrow(
      /No schema files found/,
    );
    expect(admin.statements).toEqual([]);
  });

  it('stops at the first failing file and still releases the lock', async () => {
    const admin = recorder('A');
    const dir = dirWith({ '0000_a.sql': 'A', '0001_b.sql': 'B' });
    await expect(applySchema(admin, dir)).rejects.toThrow(/boom/);
    expect(admin.statements).toEqual([
      'SELECT pg_advisory_lock($1)',
      'A',
      'SELECT pg_advisory_unlock($1)',
    ]);
  });
});

describe('scramSha256Verifier', () => {
  it('matches an independently computed verifier', () => {
    // The expected value was produced with Python's hashlib and hmac, not with
    // this code, for the same password, salt and iteration count.
    const salt = Buffer.from(Array.from({ length: 16 }, (_, i) => i));
    expect(scramSha256Verifier('correct-horse-battery-staple', salt)).toBe(
      'SCRAM-SHA-256$4096:AAECAwQFBgcICQoLDA0ODw==' +
        '$kWNFaTEPbUt9WrpDQi/SVLi++w5hBzrJjZHv9AoFZlM=' +
        ':thnlKrViH0JqoSdbWrksVs+mYMBgtGd1lhG9C8ym4xQ=',
    );
  });

  it('uses a fresh salt each time', () => {
    const password = 'x'.repeat(32);
    expect(scramSha256Verifier(password)).not.toBe(scramSha256Verifier(password));
  });

  it('never contains the password', () => {
    const password = 'Recognisable-Password-0123456789';
    expect(scramSha256Verifier(password)).not.toContain(password);
  });
});

describe('service role passwords', () => {
  it('accepts what `openssl rand -hex 32` produces', () => {
    expect(isValidServiceRolePassword('0123456789abcdef'.repeat(4))).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['15 characters', 'a'.repeat(15)],
    ['257 characters', 'a'.repeat(257)],
    ['@', `${'a'.repeat(20)}@`],
    [':', `${'a'.repeat(20)}:`],
    ['/', `${'a'.repeat(20)}/`],
    ['%', `${'a'.repeat(20)}%`],
    ['a single quote', `${'a'.repeat(20)}'`],
    ['a space', `${'a'.repeat(20)} `],
    ['a newline', `${'a'.repeat(20)}\n`],
    ['non-ASCII', `${'a'.repeat(20)}ü`],
  ])('refuses %s', (_why, password) => {
    expect(isValidServiceRolePassword(password)).toBe(false);
  });

  it('writes a statement that holds a verifier and not the password', async () => {
    const admin = recorder();
    const password = 'Recognisable-Password-0123456789';
    await setServiceRolePassword(admin, 'roster_app', password);
    expect(admin.statements).toHaveLength(1);
    expect(admin.statements[0]).toMatch(
      /^ALTER ROLE roster_app WITH LOGIN PASSWORD 'SCRAM-SHA-256\$4096:[A-Za-z0-9+/=$:]+'$/,
    );
    expect(admin.statements[0]).not.toContain(password);
  });

  it('refuses a role that is not one of Roster`s, whatever the type says', async () => {
    // The role name is written into the statement, so the fixed list is the
    // only thing between a caller's string and the SQL.
    const admin = recorder();
    const role = 'postgres; DROP TABLE connected_accounts' as unknown as ServiceRole;
    await expect(setServiceRolePassword(admin, role, 'a'.repeat(32))).rejects.toThrow(
      /Not a Roster service role/,
    );
    expect(admin.statements).toEqual([]);
  });

  it('refuses an unusable password without sending anything', async () => {
    const admin = recorder();
    await expect(setServiceRolePassword(admin, 'roster_app', "it's short")).rejects.toThrow(
      /must be 16 to 256 characters/,
    );
    expect(admin.statements).toEqual([]);
  });
});

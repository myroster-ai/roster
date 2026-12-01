/**
 * An error that leaves this package must not carry a statement or the values
 * bound to it. See src/query-errors.ts for why that matters here.
 *
 * Three layers, because each catches something the others cannot:
 *
 * 1. The helper on its own, against drizzle's real error class.
 * 2. Every public entry point of this package, called against a database that
 *    refuses the connection. No Postgres needed, so this runs everywhere, and
 *    it fails if a method is added without being listed (and so, guarded).
 * 3. Against a real Postgres, a statement that fails INSIDE the directory's
 *    transaction: the one shape the second layer cannot produce, because there
 *    the transaction never opens.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import {
  checkRlsPosture,
  checkSweepCapability,
  createDb,
  driverErrors,
  PostgresAccountDirectory,
  PostgresAccountStore,
  PostgresOAuthClientStore,
  toDriverError,
  type DbHandle,
} from '../src';

/** Planted in every argument that is bound to a statement. */
const MARKER = 'MARKER-7f3c9a';
const OWNER = '33333333-3333-4333-8333-333333333333';

/** What drizzle's wrapper puts in a message, plus the planted value. */
function expectNoStatement(err: unknown): void {
  expect(err).toBeInstanceOf(Error);
  expect(err).not.toBeInstanceOf(DrizzleQueryError);
  const text = `${(err as Error).message}\n${String(err)}`;
  expect(text).not.toMatch(/Failed query/i);
  expect(text).not.toMatch(/\bparams:/i);
  expect(text).not.toContain(MARKER);
}

async function rejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (err) {
    return err;
  }
  throw new Error('expected the call to fail');
}

describe('toDriverError', () => {
  const driver = Object.assign(new Error('duplicate key value violates unique constraint'), {
    code: '23505',
  });

  it('returns the error the driver raised', () => {
    const wrapped = new DrizzleQueryError('insert into t values ($1)', [MARKER], driver);
    // The premise of this whole file: without unwrapping, the value is right there.
    expect(wrapped.message).toContain(MARKER);
    expect(toDriverError(wrapped)).toBe(driver);
  });

  it('unwraps a wrapper inside a wrapper', () => {
    const inner = new DrizzleQueryError('select $1', [MARKER], driver);
    const outer = new DrizzleQueryError('select $1', [MARKER], inner);
    expect(toDriverError(outer)).toBe(driver);
  });

  it('never passes the wrapper on, even when nothing is inside it', () => {
    const empty = new DrizzleQueryError('select $1', [MARKER]);
    expectNoStatement(toDriverError(empty));
  });

  it('leaves every other error exactly as it is', () => {
    const own = new Error('no account 123');
    expect(toDriverError(own)).toBe(own);
    expect(toDriverError('a string')).toBe('a string');
    expect(toDriverError(undefined)).toBeUndefined();
  });
});

describe('driverErrors', () => {
  it('passes a result through', async () => {
    await expect(driverErrors(Promise.resolve(42))).resolves.toBe(42);
  });

  it('rejects with the driver error, not the wrapper', async () => {
    const driver = new Error('connection terminated');
    const failing = Promise.reject(new DrizzleQueryError('select $1', [MARKER], driver));
    await expect(driverErrors(failing)).rejects.toBe(driver);
  });
});

describe('every entry point, against a database that refuses the connection', () => {
  // Port 1 on loopback: nothing listens there, so the connection is refused at
  // once and every statement fails in the driver. A handle per call, because
  // the driver waits longer before each reconnect and one shared handle would
  // make the later calls slow.
  const UNREACHABLE = 'postgres://roster:unused@127.0.0.1:1/roster';

  async function failing(run: (handle: DbHandle) => Promise<unknown>): Promise<unknown> {
    const handle = createDb(UNREACHABLE, { max: 1 });
    try {
      return await rejection(() => run(handle));
    } finally {
      await handle.close();
    }
  }

  const tokens = {
    encAccessToken: `{"ct":"${MARKER}"}`,
    encRefreshToken: `{"ct":"${MARKER}"}`,
    kmsKeyVersion: 'local:v1',
    scopes: [MARKER],
    status: 'active' as const,
  };

  const directory: Record<string, (d: PostgresAccountDirectory) => Promise<unknown>> = {
    findByAlias: (d) => d.findByAlias({ ownerId: OWNER, provider: 'linear', alias: MARKER }),
    findByProviderAccount: (d) => d.findByProviderAccount(OWNER, 'linear', MARKER),
    listByOwner: (d) => d.listByOwner(OWNER),
    insert: (d) =>
      d.insert({
        ...tokens,
        ownerId: OWNER,
        provider: 'linear',
        alias: MARKER,
        providerAccountId: MARKER,
        accountEmail: `${MARKER}@example.com`,
        accessExpiresAt: null,
        nextRefreshDueAt: null,
      }),
    updateTokens: (d) =>
      d.updateTokens(
        { id: OWNER, ownerId: OWNER },
        { ...tokens, accessExpiresAt: null, nextRefreshDueAt: null },
      ),
    disconnect: (d) => d.disconnect({ id: OWNER, ownerId: OWNER }),
    rename: (d) => d.rename({ id: OWNER, ownerId: OWNER }, MARKER),
    setWriteMode: (d) => d.setWriteMode({ id: OWNER, ownerId: OWNER }, 'read-only'),
  };

  const store: Record<string, (s: PostgresAccountStore) => Promise<unknown>> = {
    claimDue: (s) => s.claimDue(Date.now(), 60_000, 10),
    claimOne: (s) => s.claimOne(OWNER, Date.now(), 60_000),
    commitRefresh: (s) =>
      s.commitRefresh(OWNER, {
        ...tokens,
        tokenVersion: 2,
        accessExpiresAt: Date.now(),
        refreshExpiresAt: null,
        nextRefreshDueAt: Date.now(),
      }),
    markStatus: (s) => s.markStatus(OWNER, 'needs_reauth', MARKER),
  };

  const client = {
    provider: 'linear',
    issuer: `https://${MARKER}.example.com`,
    clientId: MARKER,
    encClientSecret: `{"ct":"${MARKER}"}`,
    kmsKeyVersion: 'local:v1',
    redirectUri: `https://roster.example.com/${MARKER}`,
    scopes: [MARKER],
  };

  const clients: Record<string, (c: PostgresOAuthClientStore) => Promise<unknown>> = {
    find: (c) => c.find('linear', client.redirectUri),
    findForIssuer: (c) => c.findForIssuer('linear', client.issuer),
    save: (c) => c.save(client),
  };

  /** Public methods of a class: what its prototype has, minus the private helpers. */
  function publicMethods(proto: object, helpers: string[] = []): string[] {
    return Object.getOwnPropertyNames(proto)
      .filter((name) => name !== 'constructor' && !helpers.includes(name))
      .filter((name) => typeof Object.getOwnPropertyDescriptor(proto, name)?.value === 'function')
      .sort();
  }

  it('covers every public method, so a new one cannot skip this test', () => {
    expect(Object.keys(directory).sort()).toEqual(
      publicMethods(PostgresAccountDirectory.prototype, ['withOwner', 'audit']),
    );
    expect(Object.keys(store).sort()).toEqual(publicMethods(PostgresAccountStore.prototype));
    expect(Object.keys(clients).sort()).toEqual(publicMethods(PostgresOAuthClientStore.prototype));
  });

  for (const [name, call] of Object.entries(directory)) {
    it(`PostgresAccountDirectory.${name}`, async () => {
      expectNoStatement(await failing((h) => call(new PostgresAccountDirectory(h.db))));
    });
  }

  for (const [name, call] of Object.entries(store)) {
    it(`PostgresAccountStore.${name}`, async () => {
      expectNoStatement(
        await failing((h) => call(new PostgresAccountStore(h.db, { leaseOwner: MARKER }))),
      );
    });
  }

  for (const [name, call] of Object.entries(clients)) {
    it(`PostgresOAuthClientStore.${name}`, async () => {
      expectNoStatement(await failing((h) => call(new PostgresOAuthClientStore(h.db))));
    });
  }

  it('checkRlsPosture', async () => {
    expectNoStatement(await failing((h) => checkRlsPosture(h.db)));
  });

  it('checkSweepCapability', async () => {
    expectNoStatement(await failing((h) => checkSweepCapability(h.db)));
  });
});

const PG_URL = process.env.ROSTER_TEST_DATABASE_URL;

describe.runIf(PG_URL)('a statement that fails inside the directory transaction', () => {
  let handle: DbHandle;

  beforeAll(() => {
    handle = createDb(PG_URL as string, { max: 1 });
  });
  afterAll(async () => handle.close());

  it('surfaces the Postgres error, without the statement or its values', async () => {
    const dir = new PostgresAccountDirectory(handle.db);
    // Not a uuid, so Postgres rejects the UPDATE itself. The transaction is
    // open and the owner is set by then; this is a failed statement, not a
    // failed connection. Nothing is written.
    const err = await rejection(() =>
      dir.updateTokens(
        { id: 'not-a-uuid', ownerId: OWNER },
        {
          encAccessToken: `{"ct":"${MARKER}"}`,
          encRefreshToken: `{"ct":"${MARKER}"}`,
          accessExpiresAt: null,
          nextRefreshDueAt: null,
          kmsKeyVersion: 'local:v1',
          scopes: [MARKER],
          status: 'active',
        },
      ),
    );
    expectNoStatement(err);
    // The SQLSTATE survives, which is what callers key on: 22P02 is "invalid
    // text representation".
    expect((err as { code?: string }).code).toBe('22P02');
  });
});

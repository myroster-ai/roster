/**
 * One contract, both AccountStore implementations.
 *
 * This suite exists because of what its absence cost. The refresher was fully
 * written and fully unit-tested against `InMemoryAccountStore`, and had never
 * run a single statement against Postgres — there was no Postgres implementation
 * to run. So "the engine behind no re-auth for a month" was, in production,
 * nothing at all.
 *
 * The properties worth protecting are the ones a double cannot prove on its own:
 *
 *  - the lease really is atomic under concurrency (`FOR UPDATE SKIP LOCKED`),
 *    because a duplicated refresh of a ROTATING provider does not waste effort,
 *    it destroys the account;
 *  - the aliased `RETURNING` projection actually maps onto AccountRecord —
 *    raw `db.execute` skips drizzle's column mapping, so a wrong alias yields
 *    `undefined` timestamps and silently zeroed expiries rather than an error;
 *  - `token_version` genuinely rejects a stale writer.
 *
 * Postgres is exercised only when ROSTER_TEST_DATABASE_URL is set, so the
 * default `pnpm run check` stays hermetic:
 *
 *   docker run --rm -d -p 55432:5432 -e POSTGRES_PASSWORD=roster \
 *     -e POSTGRES_DB=roster --name roster-test-pg postgres:16
 *   ROSTER_TEST_DATABASE_URL=postgres://postgres:roster@127.0.0.1:55432/roster \
 *     pnpm vitest run packages/db
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { AccountRecord, AccountStore } from '@roster/core-domain';
import { InMemoryAccountStore } from '@roster/testkit';
import { createDb, PostgresAccountStore, type DbHandle } from '../src';

const PG_URL = process.env.ROSTER_TEST_DATABASE_URL;

const OWNER = '33333333-3333-4333-8333-333333333333';
const ACCT = '44444444-4444-4444-8444-444444444444';
const OTHER = '55555555-5555-4555-8555-555555555555';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

/** t=0 is not a usable epoch for a timestamptz column, so anchor somewhere real. */
const T0 = Date.UTC(2026, 7, 7, 12, 0, 0);

function record(over: Partial<AccountRecord> = {}): AccountRecord {
  // One provider account per alias, as the unique index on the table requires.
  const alias = over.alias ?? 'work';
  return {
    id: ACCT,
    ownerId: OWNER,
    provider: 'linear',
    alias,
    providerAccountId: `pa-${alias}`,
    encRefreshToken: '{"ct":"refresh-v1"}',
    encAccessToken: '{"ct":"access-v1"}',
    kmsKeyVersion: 'local:v1',
    tokenVersion: 1,
    accessExpiresAt: T0 + 24 * HOUR,
    refreshExpiresAt: null,
    nextRefreshDueAt: T0 + 24 * HOUR - 10 * MIN,
    status: 'active',
    refreshLeaseUntil: null,
    ...over,
  };
}

interface Impl {
  name: string;
  setupAll?: () => Promise<void>;
  /** Fresh store, seeded with the given records. */
  reset: (seed: AccountRecord[]) => Promise<AccountStore>;
  /** Read a row back, whatever the backing storage. */
  read: (id: string) => Promise<AccountRecord | undefined>;
  teardownAll?: () => Promise<void>;
}

let memory: InMemoryAccountStore | undefined;

const inMemory: Impl = {
  name: 'InMemoryAccountStore',
  reset: async (seed) => {
    memory = new InMemoryAccountStore();
    for (const r of seed) memory.seed(r);
    return memory;
  },
  read: async (id) => memory?.get(id),
};

let handle: DbHandle | undefined;
let admin: Awaited<ReturnType<typeof openAdmin>> | undefined;

async function openAdmin() {
  const { default: postgres } = await import('postgres');
  return postgres(PG_URL as string, { max: 1, onnotice: () => {} });
}

const postgresImpl: Impl = {
  name: 'PostgresAccountStore',
  setupAll: async () => {
    admin = await openAdmin();
    handle = createDb(PG_URL as string, { max: 4 });
  },
  reset: async (seed) => {
    const db = admin as NonNullable<typeof admin>;
    // Scoped DELETE, never TRUNCATE: ROSTER_TEST_DATABASE_URL may point at the
    // same database as DATABASE_URL, and a bare TRUNCATE would wipe real
    // accounts on every beforeEach.
    await db.unsafe('DELETE FROM connected_accounts WHERE owner_id = ANY($1::uuid[])', [
      [OWNER, OTHER],
    ]);
    for (const r of seed) {
      await db.unsafe(
        `INSERT INTO connected_accounts
           (id, owner_id, provider, alias, provider_account_id, account_email, scopes,
            enc_refresh_token, enc_access_token, kms_key_version, token_version,
            token_expires_at, refresh_token_expires_at, next_refresh_due_at,
            refresh_lease_until, status)
         VALUES ($1,$2,$3,$4,$5,NULL,'{}'::text[],$6,$7,$8,$9,
                 $10::timestamptz,$11::timestamptz,$12::timestamptz,$13::timestamptz,$14)`,
        [
          r.id,
          r.ownerId,
          r.provider,
          r.alias,
          r.providerAccountId,
          r.encRefreshToken,
          r.encAccessToken,
          r.kmsKeyVersion,
          r.tokenVersion,
          new Date(r.accessExpiresAt).toISOString(),
          r.refreshExpiresAt === null ? null : new Date(r.refreshExpiresAt).toISOString(),
          new Date(r.nextRefreshDueAt).toISOString(),
          r.refreshLeaseUntil === null ? null : new Date(r.refreshLeaseUntil).toISOString(),
          r.status,
        ],
      );
    }
    return new PostgresAccountStore((handle as DbHandle).db);
  },
  read: async (id) => {
    const rows = await (admin as NonNullable<typeof admin>).unsafe(
      'SELECT * FROM connected_accounts WHERE id = $1',
      [id],
    );
    const row = rows[0];
    if (!row) return undefined;
    const ms = (v: unknown) => (v ? new Date(v as string).getTime() : null);
    return {
      id: row.id as string,
      ownerId: row.owner_id as string,
      provider: row.provider as string,
      alias: row.alias as string,
      providerAccountId: row.provider_account_id as string,
      encRefreshToken: row.enc_refresh_token as string,
      encAccessToken: row.enc_access_token as string | null,
      kmsKeyVersion: row.kms_key_version as string,
      tokenVersion: Number(row.token_version),
      accessExpiresAt: ms(row.token_expires_at) ?? 0,
      refreshExpiresAt: ms(row.refresh_token_expires_at),
      nextRefreshDueAt: ms(row.next_refresh_due_at) ?? 0,
      status: row.status as AccountRecord['status'],
      refreshLeaseUntil: ms(row.refresh_lease_until),
    };
  },
  teardownAll: async () => {
    await handle?.close();
    await admin?.end({ timeout: 5 });
    handle = undefined;
    admin = undefined;
  },
};

const impls: Impl[] = [inMemory, ...(PG_URL ? [postgresImpl] : [])];

if (!PG_URL) {
  if (process.env.CI) {
    throw new Error(
      'ROSTER_TEST_DATABASE_URL is unset in CI. The AccountStore contract suite ' +
        'would skip PostgresAccountStore and still pass — which is exactly the ' +
        'blind spot that once let a broken refresh ship. Start a Postgres service and set the ' +
        'variable (see .github/workflows/ci.yml).',
    );
  }
  // eslint-disable-next-line no-console
  console.warn('[contract] ROSTER_TEST_DATABASE_URL unset — PostgresAccountStore NOT verified');
}

for (const impl of impls) {
  describe(impl.name, () => {
    beforeAll(async () => impl.setupAll?.());
    afterAll(async () => impl.teardownAll?.());

    let store: AccountStore;
    beforeEach(async () => {
      store = await impl.reset([record()]);
    });

    describe('claimDue', () => {
      it('does not claim an account before it is due', async () => {
        expect(await store.claimDue(T0, 2 * MIN, 10)).toHaveLength(0);
      });

      it('claims a due account and marks it refreshing under a lease', async () => {
        const now = T0 + 24 * HOUR;
        const claimed = await store.claimDue(now, 2 * MIN, 10);

        expect(claimed).toHaveLength(1);
        expect(claimed[0]?.id).toBe(ACCT);
        // The projection: a wrong RETURNING alias shows up here as 0/undefined
        // rather than as a query error.
        expect(claimed[0]?.encRefreshToken).toBe('{"ct":"refresh-v1"}');
        expect(claimed[0]?.accessExpiresAt).toBe(T0 + 24 * HOUR);
        expect(claimed[0]?.tokenVersion).toBe(1);
        expect(claimed[0]?.ownerId).toBe(OWNER);

        const row = await impl.read(ACCT);
        expect(row?.status).toBe('refreshing');
        expect(row?.refreshLeaseUntil).toBe(now + 2 * MIN);
      });

      it('does not hand the same account to a second claimer while leased', async () => {
        const now = T0 + 24 * HOUR;
        expect(await store.claimDue(now, 2 * MIN, 10)).toHaveLength(1);
        expect(await store.claimDue(now, 2 * MIN, 10)).toHaveLength(0);
      });

      it('re-claims once the lease has expired, so a crashed worker cannot strand a row', async () => {
        const now = T0 + 24 * HOUR;
        await store.claimDue(now, 2 * MIN, 10);
        expect(await store.claimDue(now + 3 * MIN, 2 * MIN, 10)).toHaveLength(1);
      });

      it('respects the batch limit', async () => {
        store = await impl.reset([
          record(),
          record({ id: OTHER, alias: 'second', ownerId: OWNER }),
        ]);
        expect(await store.claimDue(T0 + 24 * HOUR, 2 * MIN, 1)).toHaveLength(1);
      });
    });

    describe('claimOne', () => {
      it('claims an account that is NOT yet due', async () => {
        // The whole point of the on-demand path: the caller has a stale token in
        // hand and the scheduler's timetable is not the question.
        expect(await store.claimDue(T0, 2 * MIN, 10)).toHaveLength(0);
        const claimed = await store.claimOne(ACCT, T0, 2 * MIN);
        expect(claimed?.id).toBe(ACCT);
        expect(claimed?.encAccessToken).toBe('{"ct":"access-v1"}');
      });

      it('returns null while another claimer holds the lease', async () => {
        expect(await store.claimOne(ACCT, T0, 2 * MIN)).not.toBeNull();
        expect(await store.claimOne(ACCT, T0, 2 * MIN)).toBeNull();
      });

      it('returns null for an unknown id', async () => {
        expect(await store.claimOne(OTHER, T0, 2 * MIN)).toBeNull();
      });

      it('refuses an account in a terminal status', async () => {
        // Claim first: markStatus only finalises a row the caller holds.
        await store.claimOne(ACCT, T0, 2 * MIN);
        await store.markStatus(ACCT, 'needs_reauth', 'terminal');
        expect(await store.claimOne(ACCT, T0, 2 * MIN)).toBeNull();
      });

      it('refuses an account with no refresh token to spend', async () => {
        store = await impl.reset([]);
        expect(await store.claimOne(ACCT, T0, 2 * MIN)).toBeNull();
      });
    });

    describe('commitRefresh', () => {
      it('persists both tokens, the new expiry, and releases the lease', async () => {
        const now = T0 + 24 * HOUR;
        const claimed = await store.claimOne(ACCT, now, 2 * MIN);

        await store.commitRefresh(ACCT, {
          encAccessToken: '{"ct":"access-v2"}',
          encRefreshToken: '{"ct":"refresh-v2"}',
          kmsKeyVersion: 'local:v1',
          tokenVersion: (claimed as AccountRecord).tokenVersion + 1,
          accessExpiresAt: now + 24 * HOUR,
          refreshExpiresAt: null,
          nextRefreshDueAt: now + 24 * HOUR - 10 * MIN,
          status: 'active',
        });

        const row = await impl.read(ACCT);
        // The access token is the assertion that matters: committing only the
        // refresh token is what made a "successful" refresh useless.
        expect(row?.encAccessToken).toBe('{"ct":"access-v2"}');
        expect(row?.encRefreshToken).toBe('{"ct":"refresh-v2"}');
        expect(row?.accessExpiresAt).toBe(now + 24 * HOUR);
        expect(row?.tokenVersion).toBe(2);
        expect(row?.status).toBe('active');
        expect(row?.refreshLeaseUntil).toBeNull();
      });

      it('rejects a stale writer rather than clobbering a newer token', async () => {
        const now = T0 + 24 * HOUR;
        await store.claimOne(ACCT, now, 2 * MIN);
        const commit = {
          encAccessToken: '{"ct":"a"}',
          encRefreshToken: '{"ct":"r"}',
          kmsKeyVersion: 'local:v1',
          tokenVersion: 2,
          accessExpiresAt: now + HOUR,
          refreshExpiresAt: null,
          nextRefreshDueAt: now + HOUR - 10 * MIN,
          status: 'active' as const,
        };
        await store.commitRefresh(ACCT, commit);
        // Same expected version a second time: the row has moved on to 2, so
        // this writer is working from a snapshot that no longer exists.
        await expect(store.commitRefresh(ACCT, commit)).rejects.toThrow(/token_version/);
      });
    });

    describe('markStatus', () => {
      it('records the status and frees the lease so the next retry is not locked out', async () => {
        await store.claimOne(ACCT, T0, 2 * MIN);
        await store.markStatus(ACCT, 'active', 'transient');

        const row = await impl.read(ACCT);
        expect(row?.status).toBe('active');
        expect(row?.refreshLeaseUntil).toBeNull();
      });

      it('ignores a worker whose lease was taken over and finished by someone else', async () => {
        // A claims, then stalls past its lease.
        await store.claimOne(ACCT, T0, 2 * MIN);
        const later = T0 + 3 * MIN;

        // B takes over and commits a working token.
        const claimed = await store.claimOne(ACCT, later, 2 * MIN);
        expect(claimed).not.toBeNull();
        await store.commitRefresh(ACCT, {
          encAccessToken: '{"ct":"access-v2"}',
          encRefreshToken: '{"ct":"refresh-v2"}',
          kmsKeyVersion: 'local:v1',
          tokenVersion: (claimed as AccountRecord).tokenVersion + 1,
          accessExpiresAt: later + 24 * HOUR,
          refreshExpiresAt: null,
          nextRefreshDueAt: later + 24 * HOUR - 10 * MIN,
          status: 'active',
        });

        // A finally fails. Marking needs_reauth here would tell the user to
        // reconnect an account that is working perfectly.
        await store.markStatus(ACCT, 'needs_reauth', 'terminal');

        const row = await impl.read(ACCT);
        expect(row?.status).toBe('active');
        expect(row?.encAccessToken).toBe('{"ct":"access-v2"}');
      });
    });
  });
}

/**
 * Disconnect-during-refresh, against the real database only.
 *
 * `InMemoryAccountStore` has no concept of a soft delete, so this boundary
 * cannot be expressed there. It is exactly the kind of gap that hides in a
 * double: the claim predicates DO filter `deleted_at`, which makes the hole look
 * closed — but a row claimed while live and disconnected a moment later is
 * already past that check.
 */
describe.runIf(PG_URL)('PostgresAccountStore and disconnect', () => {
  beforeAll(async () => postgresImpl.setupAll?.());
  afterAll(async () => postgresImpl.teardownAll?.());

  async function disconnect() {
    // What PostgresAccountDirectory.disconnect does: hide the row and shred the
    // ciphertext.
    await (admin as NonNullable<typeof admin>).unsafe(
      `UPDATE connected_accounts
         SET deleted_at = now(), status = 'revoked',
             enc_access_token = NULL, enc_refresh_token = NULL
       WHERE id = $1`,
      [ACCT],
    );
  }

  it('refuses to write fresh tokens back into a row disconnected mid-refresh', async () => {
    const store = await postgresImpl.reset([record()]);
    const now = T0 + 24 * HOUR;
    const claimed = await store.claimOne(ACCT, now, 2 * MIN);
    expect(claimed).not.toBeNull();

    // The user disconnects while the provider call is in flight.
    await disconnect();

    await expect(
      store.commitRefresh(ACCT, {
        encAccessToken: '{"ct":"resurrected-access"}',
        encRefreshToken: '{"ct":"resurrected-refresh"}',
        kmsKeyVersion: 'local:v1',
        tokenVersion: (claimed as AccountRecord).tokenVersion + 1,
        accessExpiresAt: now + 24 * HOUR,
        refreshExpiresAt: null,
        nextRefreshDueAt: now + 24 * HOUR - 10 * MIN,
        status: 'active',
      }),
    ).rejects.toThrow();

    // The shred has to hold. A credential the user asked us to destroy must not
    // reappear, re-encrypted, seconds after its deletion.
    const row = await postgresImpl.read(ACCT);
    expect(row?.encAccessToken).toBeNull();
    expect(row?.encRefreshToken).toBeNull();
    expect(row?.status).toBe('revoked');
  });

  it('does not resurrect a disconnected row via markStatus either', async () => {
    const store = await postgresImpl.reset([record()]);
    await store.claimOne(ACCT, T0 + 24 * HOUR, 2 * MIN);
    await disconnect();

    await store.markStatus(ACCT, 'needs_reauth', 'terminal');

    // `revoked` is the truth: the user disconnected it. `needs_reauth` would
    // invite them to reconnect something they deliberately removed.
    const row = await postgresImpl.read(ACCT);
    expect(row?.status).toBe('revoked');
  });
});

/**
 * Concurrency, against the real database only.
 *
 * The in-memory double cannot express this: its "claim" is synchronous JS, so it
 * is single-threaded by construction and would pass no matter what the SQL said.
 * `FOR UPDATE SKIP LOCKED` is the actual mechanism protecting a rotating
 * provider's refresh token, and this is the only place it is exercised.
 */
describe.runIf(PG_URL)('PostgresAccountStore under concurrency', () => {
  beforeAll(async () => postgresImpl.setupAll?.());
  afterAll(async () => postgresImpl.teardownAll?.());

  it('hands one due account to exactly one of several simultaneous claimers', async () => {
    const store = await postgresImpl.reset([record()]);
    const now = T0 + 24 * HOUR;

    const results = await Promise.all([
      store.claimDue(now, 2 * MIN, 10),
      store.claimDue(now, 2 * MIN, 10),
      store.claimDue(now, 2 * MIN, 10),
      store.claimDue(now, 2 * MIN, 10),
    ]);

    expect(results.flat()).toHaveLength(1);
  });

  it('hands one account to exactly one of several simultaneous on-demand claimers', async () => {
    const store = await postgresImpl.reset([record()]);

    const results = await Promise.all([
      store.claimOne(ACCT, T0, 2 * MIN),
      store.claimOne(ACCT, T0, 2 * MIN),
      store.claimOne(ACCT, T0, 2 * MIN),
      store.claimOne(ACCT, T0, 2 * MIN),
    ]);

    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });
});

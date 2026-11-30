/**
 * PostgresAccountStore — the refresher's store, against a real database
 *.
 *
 * Until this existed the only implementation of `AccountStore` was
 * `InMemoryAccountStore` in the testkit. The refresher was fully written, fully
 * tested, and had never once been pointed at Postgres — so "the engine behind
 * no re-auth for a month" ran exclusively in unit tests. That is the second half
 * of why Linear accounts died overnight: even had the connector declared its
 * longevity correctly, nothing was in a position to act on it.
 *
 * Three things this must get right that the in-memory double does not model:
 *
 * 1. THE LEASE IS THE CONCURRENCY CONTROL. `claimDue` and `claimOne` both mark
 *    rows `refreshing` and stamp `refresh_lease_until` in ONE statement, using
 *    `FOR UPDATE SKIP LOCKED` so a second worker skips a locked row instead of
 *    blocking on it and then duplicating the work. For a rotating provider
 *    (Linear is one) a duplicated refresh is not wasted effort — the second
 *    rotation invalidates the first token and bricks the account.
 * 2. TIME UNITS. The domain speaks epoch milliseconds; the columns are
 *    `timestamptz`. Converted here and nowhere else, exactly as
 *    PostgresAccountDirectory does it.
 * 3. SOFT DELETE. Every predicate filters `deleted_at IS NULL`. A disconnected
 *    account must not be woken up and refreshed back into usefulness.
 *
 * NOT owner-scoped, deliberately: `claimDue` sweeps across every tenant, which
 * is the whole point of a scheduler. Its isolation is the database role it
 * connects as, not a WHERE clause. Do not "fix" this to match
 * PostgresAccountDirectory.
 */

import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import type {
  AccountRecord,
  AccountStatus,
  AccountStore,
  RefreshCommit,
} from '@roster/core-domain';
import { connectedAccounts } from './schema';
import type { RosterDb } from './client';
import { driverErrors } from './query-errors';

/**
 * Statuses a refresh must not touch.
 *
 * `refreshing` is absent on purpose — it is not terminal, and excluding it would
 * make a crashed worker's row unclaimable forever. The lease timestamp is what
 * protects a row that is genuinely in flight, and a lease expires; a status does
 * not.
 */
const UNCLAIMABLE: readonly AccountStatus[] = ['needs_reauth', 'revoked', 'verify_needed'];

/** Mutable copy for the driver, which does not accept a readonly array. */
const UNCLAIMABLE_ARRAY: string[] = [...UNCLAIMABLE];

/**
 * Exactly the columns `claimDue`/`claimOne` return, aliased to the names used
 * here.
 *
 * Aliased rather than `returning ca.*` because `db.execute` with raw SQL skips
 * drizzle's column mapping: a `*` hands back snake_case keys and string
 * timestamps, so every `.getTime()` below would be reading `undefined` and each
 * claimed record would silently carry a zeroed expiry. Naming the columns makes
 * the shape a statement rather than an assumption.
 */
const CLAIM_COLUMNS: SQL = sql`
  ca.id as "id",
  ca.owner_id as "ownerId",
  ca.provider as "provider",
  ca.alias as "alias",
  ca.provider_account_id as "providerAccountId",
  ca.enc_refresh_token as "encRefreshToken",
  ca.enc_access_token as "encAccessToken",
  ca.kms_key_version as "kmsKeyVersion",
  ca.token_version as "tokenVersion",
  ca.token_expires_at as "tokenExpiresAt",
  ca.refresh_token_expires_at as "refreshTokenExpiresAt",
  ca.next_refresh_due_at as "nextRefreshDueAt",
  ca.refresh_lease_until as "refreshLeaseUntil",
  ca.status as "status"
`;

// A `type`, not an `interface`: drizzle's `execute<T>` constrains T to
// Record<string, unknown>, and only type aliases get the implicit index
// signature that satisfies it.
type ClaimRow = {
  id: string;
  ownerId: string;
  provider: string;
  alias: string;
  providerAccountId: string;
  encRefreshToken: string;
  encAccessToken: string | null;
  kmsKeyVersion: string;
  tokenVersion: number | string;
  tokenExpiresAt: Date | string | null;
  refreshTokenExpiresAt: Date | string | null;
  nextRefreshDueAt: Date | string | null;
  refreshLeaseUntil: Date | string | null;
  status: string;
};

/**
 * epoch ms -> an ISO string for a `::timestamptz` parameter.
 *
 * A `Date` cannot be passed here. Drizzle's typed queries know each column's
 * type and serialise a Date for you; a raw `sql` template has no column to infer
 * from, so the Date reaches postgres.js unconverted and the driver throws
 * `The "string" argument must be of type string ... Received an instance of
 * Date` at bind time. Found by running this against a real Postgres — the
 * statements are otherwise valid SQL and no amount of type-checking would have
 * said a word.
 */
function isoUtc(epoch: number): string {
  return new Date(epoch).toISOString();
}

/** timestamptz -> epoch ms. postgres.js may hand back a Date or an ISO string. */
function epochMs(v: Date | string | null): number | null {
  if (v === null) return null;
  return v instanceof Date ? v.getTime() : new Date(v).getTime();
}

function toRecord(row: ClaimRow): AccountRecord {
  return {
    id: row.id,
    ownerId: row.ownerId,
    provider: row.provider,
    alias: row.alias,
    providerAccountId: row.providerAccountId,
    // Non-null by construction: every claim predicate requires a refresh token,
    // because an account without one has nothing to refresh WITH.
    encRefreshToken: row.encRefreshToken,
    encAccessToken: row.encAccessToken,
    kmsKeyVersion: row.kmsKeyVersion,
    tokenVersion: Number(row.tokenVersion),
    // A claimable row always has an expiry. 0 is the safe direction if one ever
    // slips through: it reads as "expired long ago", so the row gets refreshed
    // rather than trusted.
    accessExpiresAt: epochMs(row.tokenExpiresAt) ?? 0,
    refreshExpiresAt: epochMs(row.refreshTokenExpiresAt),
    nextRefreshDueAt: epochMs(row.nextRefreshDueAt) ?? 0,
    status: row.status as AccountStatus,
    refreshLeaseUntil: epochMs(row.refreshLeaseUntil),
  };
}

export interface PostgresAccountStoreOptions {
  /**
   * Identifies this worker in `refresh_lease_owner`. Purely diagnostic — the
   * lease is enforced by the timestamp, not by the name — but without it a stuck
   * lease gives no clue which process took it.
   */
  leaseOwner?: string;
}

export class PostgresAccountStore implements AccountStore {
  private readonly leaseOwner: string;

  constructor(
    private readonly db: RosterDb,
    opts: PostgresAccountStoreOptions = {},
  ) {
    this.leaseOwner = opts.leaseOwner ?? 'roster';
  }

  /**
   * Claim every account due for a scheduled refresh.
   *
   * The inner SELECT ... FOR UPDATE SKIP LOCKED picks the rows; the outer UPDATE
   * stamps the lease. Splitting claim and mark across two statements would
   * reopen the window this exists to close.
   */
  async claimDue(now: number, leaseMs: number, limit: number): Promise<AccountRecord[]> {
    const at = isoUtc(now);
    const until = isoUtc(now + leaseMs);
    const rows = await driverErrors(
      this.db.execute<ClaimRow>(sql`
      update connected_accounts as ca
      set status = 'refreshing',
          refresh_lease_until = ${until}::timestamptz,
          refresh_lease_owner = ${this.leaseOwner},
          updated_at = now()
      from (
        select id from connected_accounts
        where deleted_at is null
          and enc_refresh_token is not null
          and next_refresh_due_at is not null
          and next_refresh_due_at <= ${at}::timestamptz
          and (refresh_lease_until is null or refresh_lease_until < ${at}::timestamptz)
          and status <> all(${sql.param(UNCLAIMABLE_ARRAY)})
        order by next_refresh_due_at
        limit ${limit}
        for update skip locked
      ) as due
      where ca.id = due.id
      returning ${CLAIM_COLUMNS}
    `),
    );
    return [...rows].map(toRecord);
  }

  /**
   * Claim ONE account for an on-demand refresh.
   *
   * Ignores `next_refresh_due_at` — the caller has a request in hand and already
   * knows the token is stale, so the scheduler's opinion about timing is not the
   * question. Everything else (lease, soft delete, terminal status, a refresh
   * token to actually spend) is checked exactly as the scheduled path checks it.
   */
  async claimOne(id: string, now: number, leaseMs: number): Promise<AccountRecord | null> {
    const at = isoUtc(now);
    const until = isoUtc(now + leaseMs);
    const rows = await driverErrors(
      this.db.execute<ClaimRow>(sql`
      update connected_accounts as ca
      set status = 'refreshing',
          refresh_lease_until = ${until}::timestamptz,
          refresh_lease_owner = ${this.leaseOwner},
          updated_at = now()
      from (
        select id from connected_accounts
        where id = ${id}
          and deleted_at is null
          and enc_refresh_token is not null
          and (refresh_lease_until is null or refresh_lease_until < ${at}::timestamptz)
          and status <> all(${sql.param(UNCLAIMABLE_ARRAY)})
        for update skip locked
      ) as target
      where ca.id = target.id
      returning ${CLAIM_COLUMNS}
    `),
    );
    const row = [...rows][0];
    return row ? toRecord(row) : null;
  }

  /**
   * Persist a successful refresh and release the lease.
   *
   * `token_version = patch.tokenVersion - 1` in the predicate is the optimistic
   * guard: the caller computed the new version from the row it claimed, so if
   * anything else has written since, this matches zero rows and throws rather
   * than clobbering a newer token.
   *
   * `deleted_at IS NULL` closes a narrower window that the claim predicates
   * cannot: a row is claimed while live, the user disconnects mid-refresh, and
   * this commit then writes FRESH ciphertext into a row whose secrets disconnect
   * had just shredded. The account would stay hidden (deleted_at is untouched),
   * so nothing would resolve it — but a credential the user asked us to destroy
   * would be sitting in the database, re-encrypted moments after its deletion.
   */
  async commitRefresh(id: string, patch: RefreshCommit): Promise<void> {
    const rows = await driverErrors(
      this.db
        .update(connectedAccounts)
        .set({
          encAccessToken: patch.encAccessToken,
          encRefreshToken: patch.encRefreshToken,
          kmsKeyVersion: patch.kmsKeyVersion,
          tokenVersion: patch.tokenVersion,
          tokenExpiresAt: new Date(patch.accessExpiresAt),
          refreshTokenExpiresAt:
            patch.refreshExpiresAt === null ? null : new Date(patch.refreshExpiresAt),
          nextRefreshDueAt: new Date(patch.nextRefreshDueAt),
          status: patch.status,
          lastRefreshedAt: new Date(),
          lastRefreshError: null,
          refreshLeaseUntil: null,
          refreshLeaseOwner: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(connectedAccounts.id, id),
            eq(connectedAccounts.tokenVersion, patch.tokenVersion - 1),
            isNull(connectedAccounts.deletedAt),
          ),
        )
        .returning({ id: connectedAccounts.id }),
    );

    if (rows.length === 0) throw new Error(`token_version conflict on ${id}`);
  }

  /**
   * Record the outcome of a claimed refresh and release the lease.
   *
   * Releasing matters as much as the status: a transient failure that left the
   * lease in place would lock the account out of its own next retry until the
   * lease aged out.
   *
   * ONLY VALID ON A ROW THIS CALLER CLAIMED. The `status = 'refreshing'`
   * predicate is what makes that true, and it is a guard rather than an
   * assertion: a worker whose lease expired mid-refresh must not be able to
   * overwrite the outcome of the worker that replaced it. Without it —
   *
   *   A claims (lease 60s) → A stalls → lease expires → B claims → B refreshes
   *   successfully, commits, row is `active` with a valid token → A finally
   *   fails and marks `needs_reauth`
   *
   * — and the user is told to reconnect an account that is working perfectly.
   * The stall has to outlast the lease, so this is rare rather than impossible;
   * the cost of it happening is a silent, user-visible lie, and the cost of
   * preventing it is this line.
   *
   * A no-op is therefore a correct outcome, not an error: it means someone else
   * has already finished this refresh, and their result is the current one.
   */
  async markStatus(id: string, status: AccountStatus, errorClass?: string): Promise<void> {
    await driverErrors(
      this.db
        .update(connectedAccounts)
        .set({
          status,
          lastRefreshError: errorClass ?? null,
          refreshLeaseUntil: null,
          refreshLeaseOwner: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(connectedAccounts.id, id),
            eq(connectedAccounts.status, 'refreshing'),
            isNull(connectedAccounts.deletedAt),
          ),
        ),
    );
  }
}

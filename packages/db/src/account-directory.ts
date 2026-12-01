/**
 * PostgresAccountDirectory — the real store behind "connect once, drive by
 * alias". Implements the same port the in-memory test double does, so
 * the account/connect services are unchanged by the swap.
 *
 * Three things this must get right that the in-memory double does not model:
 *
 * 1. SOFT DELETE. `0000_init.sql` declares every index as PARTIAL over
 *    `deleted_at IS NULL`. Reads must filter the same way, or a disconnected
 *    row would still resolve by alias and hand back a revoked token.
 * 2. TIME UNITS. The domain speaks epoch milliseconds (`accessExpiresAt`); the
 *    column is `timestamptz`. Converted in both directions here, nowhere else.
 * 3. RACE-SAFE UNIQUENESS. ConnectService checks before inserting, but that is
 *    a TOCTOU window: two concurrent connects can both pass the check. The
 *    unique indexes are the real guard, so 23505 is translated into the same
 *    error shape the in-memory double raises rather than escaping as a driver
 *    error.
 *
 * SECURITY: every query — read AND write — is scoped by `owner_id`, twice over.
 *
 * 1. The `WHERE owner_id = …` in each statement below.
 * 2. Postgres RLS. Every operation runs inside a transaction that sets
 *    `roster.owner_id`, and the policy on `connected_accounts` admits only rows
 *    matching it (migration 0005). So a statement here that FORGOT its owner
 *    predicate would return that tenant's rows rather than everyone's.
 *
 * The second exists because the first is a habit, and habits are what a
 * refactor breaks. Keeping both is deliberate: the WHERE clause keeps the query
 * plans sane and keeps this file readable as the boundary it is, while the
 * policy is what holds when someone forgets.
 *
 * The setting is TRANSACTION-local, never session-local. The gateway runs behind
 * a transaction-mode pooler, so a session setting would outlive the request and
 * be inherited by the next tenant to borrow that connection — a worse leak than
 * the one being prevented.
 *
 * The refresher's `AccountStore` port (core-domain/ports.ts) is intentionally
 * NOT owner-scoped: it reaches rows via `claimDue`, which sweeps across owners
 * by design, and is isolated by its database role instead. Do not align the two.
 */

import { and, eq, isNull, sql } from 'drizzle-orm';
import type {
  AccountDirectory,
  AccountRef,
  AccountStatus,
  AccountTokenPatch,
  AliasKey,
  NewAccount,
  StoredAccount,
  WriteMode,
} from '@roster/core-domain';
import { auditLog, connectedAccounts, type ConnectedAccount } from './schema';
import type { RosterDb } from './client';
import { driverErrors } from './query-errors';

/** Postgres unique-violation SQLSTATE. */
const UNIQUE_VIOLATION = '23505';

/** Thrown when the DB rejects a write that the pre-check thought was safe. */
export class DirectoryUniqueViolationError extends Error {
  constructor(readonly constraintName: string) {
    super(`unique violation: ${constraintName}`);
    this.name = 'DirectoryUniqueViolationError';
  }
}

function toDomain(row: ConnectedAccount): StoredAccount {
  return {
    id: row.id,
    ownerId: row.ownerId,
    provider: row.provider,
    alias: row.alias,
    providerAccountId: row.providerAccountId,
    accountEmail: row.accountEmail,
    scopes: row.scopes,
    encAccessToken: row.encAccessToken,
    encRefreshToken: row.encRefreshToken,
    // timestamptz -> epoch ms, the unit the domain and refresh policy use.
    accessExpiresAt: row.tokenExpiresAt ? row.tokenExpiresAt.getTime() : null,
    nextRefreshDueAt: row.nextRefreshDueAt ? row.nextRefreshDueAt.getTime() : null,
    kmsKeyVersion: row.kmsKeyVersion,
    tokenVersion: row.tokenVersion,
    status: row.status as AccountStatus,
    // The check constraint admits only these two values.
    writeMode: row.writeMode as WriteMode,
  };
}

function expiryToColumn(epochMs: number | null): Date | null {
  return epochMs === null ? null : new Date(epochMs);
}

/** Postgres driver errors are untyped; pull out SQLSTATE + constraint safely. */
function asUniqueViolation(err: unknown): DirectoryUniqueViolationError | null {
  if (typeof err !== 'object' || err === null) return null;
  const e = err as { code?: unknown; constraint_name?: unknown; constraint?: unknown };
  if (e.code !== UNIQUE_VIOLATION) return null;
  // Fall back to 'unknown', NOT the table name: a caller distinguishing
  // alias-taken from account-already-connected would otherwise match a plausible
  // looking string and silently mis-handle the case.
  const name =
    (typeof e.constraint_name === 'string' && e.constraint_name) ||
    (typeof e.constraint === 'string' && e.constraint) ||
    'unknown';
  return new DirectoryUniqueViolationError(name);
}

/** A transaction handle, as drizzle hands it to a `db.transaction` callback. */
type Tx = Parameters<Parameters<RosterDb['transaction']>[0]>[0];

export class PostgresAccountDirectory implements AccountDirectory {
  constructor(private readonly db: RosterDb) {}

  /**
   * Run `fn` in a transaction that has `roster.owner_id` set, so the RLS policy
   * can see whose request this is.
   *
   * `set_config(..., true)` rather than `SET LOCAL` for one reason that matters:
   * SET LOCAL takes a literal, not a bind parameter, so the owner id would have
   * to be interpolated into SQL text. `set_config` is an ordinary function call
   * and takes it as a parameter, which keeps a value that arrives from a token
   * out of the statement string entirely.
   *
   * The `true` is the is_local flag — the difference between a setting that ends
   * with this transaction and one that quietly follows a pooled connection to
   * the next tenant.
   */
  private withOwner<T>(ownerId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    // Every statement of this class runs in here, so this one `driverErrors`
    // covers all of them. See query-errors.ts for what it keeps out.
    return driverErrors(
      this.db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('roster.owner_id', ${ownerId}, true)`);
        return fn(tx);
      }),
    );
  }

  /**
   * Record what happened, in the caller's transaction.
   *
   * Taking `tx` rather than reaching for `this.db` is the whole point: the audit
   * row commits with the change or not at all. A separately-committed audit
   * write can fail on its own, and the gap it leaves is precisely at the moment
   * something went wrong.
   */
  private async audit(
    tx: Tx,
    entry: {
      ownerId: string;
      action: string;
      provider?: string;
      alias?: string;
      connectedAccountId?: string;
      detail?: Record<string, unknown>;
    },
  ): Promise<void> {
    await tx.insert(auditLog).values({
      ownerId: entry.ownerId,
      action: entry.action,
      provider: entry.provider ?? null,
      alias: entry.alias ?? null,
      connectedAccountId: entry.connectedAccountId ?? null,
      // Never arguments, never ciphertext — see the schema comment.
      detail: entry.detail ?? null,
    });
  }

  /** Live rows only — a soft-deleted account must not resolve by alias. */
  private get live() {
    return isNull(connectedAccounts.deletedAt);
  }

  async findByAlias(key: AliasKey): Promise<StoredAccount | undefined> {
    return this.withOwner(key.ownerId, async (tx) => {
      const rows = await tx
        .select()
        .from(connectedAccounts)
        .where(
          and(
            eq(connectedAccounts.ownerId, key.ownerId),
            eq(connectedAccounts.provider, key.provider),
            eq(connectedAccounts.alias, key.alias),
            this.live,
          ),
        )
        .limit(1);
      return rows[0] ? toDomain(rows[0]) : undefined;
    });
  }

  async findByProviderAccount(
    ownerId: string,
    provider: string,
    providerAccountId: string,
  ): Promise<StoredAccount | undefined> {
    return this.withOwner(ownerId, async (tx) => {
      const rows = await tx
        .select()
        .from(connectedAccounts)
        .where(
          and(
            eq(connectedAccounts.ownerId, ownerId),
            eq(connectedAccounts.provider, provider),
            eq(connectedAccounts.providerAccountId, providerAccountId),
            this.live,
          ),
        )
        .limit(1);
      return rows[0] ? toDomain(rows[0]) : undefined;
    });
  }

  async listByOwner(ownerId: string): Promise<StoredAccount[]> {
    return this.withOwner(ownerId, async (tx) => {
      const rows = await tx
        .select()
        .from(connectedAccounts)
        .where(and(eq(connectedAccounts.ownerId, ownerId), this.live))
        // Matches the in-memory double's ordering so callers (and the shared
        // contract suite) see one stable order regardless of implementation.
        .orderBy(connectedAccounts.alias);
      return rows.map(toDomain);
    });
  }

  async insert(account: NewAccount): Promise<StoredAccount> {
    try {
      return await this.withOwner(account.ownerId, async (tx) => {
        const rows = await tx
          .insert(connectedAccounts)
          .values({
            ownerId: account.ownerId,
            provider: account.provider,
            alias: account.alias,
            providerAccountId: account.providerAccountId,
            accountEmail: account.accountEmail,
            scopes: account.scopes,
            encAccessToken: account.encAccessToken,
            encRefreshToken: account.encRefreshToken,
            tokenExpiresAt: expiryToColumn(account.accessExpiresAt),
            nextRefreshDueAt: expiryToColumn(account.nextRefreshDueAt),
            kmsKeyVersion: account.kmsKeyVersion,
          })
          .returning();
        const row = rows[0];
        if (!row) throw new Error('insert returned no row');
        await this.audit(tx, {
          ownerId: account.ownerId,
          action: 'account.connected',
          provider: account.provider,
          alias: account.alias,
          connectedAccountId: row.id,
        });
        return toDomain(row);
      });
    } catch (err) {
      const unique = asUniqueViolation(err);
      throw unique ?? err;
    }
  }

  async updateTokens(ref: AccountRef, patch: AccountTokenPatch): Promise<void> {
    return this.withOwner(ref.ownerId, async (tx) => {
      const rows = await tx
        .update(connectedAccounts)
        .set({
          encAccessToken: patch.encAccessToken,
          encRefreshToken: patch.encRefreshToken,
          tokenExpiresAt: expiryToColumn(patch.accessExpiresAt),
          nextRefreshDueAt: expiryToColumn(patch.nextRefreshDueAt),
          kmsKeyVersion: patch.kmsKeyVersion,
          scopes: patch.scopes,
          status: patch.status,
          // Incremented in SQL, not read-modify-write, so concurrent refreshes
          // cannot both write the same version.
          tokenVersion: sql`${connectedAccounts.tokenVersion} + 1`,
          updatedAt: new Date(),
        })
        // owner_id is part of the predicate, not just the id: a caller holding a
        // foreign account id must not be able to overwrite that tenant's tokens.
        .where(
          and(
            eq(connectedAccounts.id, ref.id),
            eq(connectedAccounts.ownerId, ref.ownerId),
            this.live,
          ),
        )
        .returning({ id: connectedAccounts.id });

      // Match the in-memory double: updating a row that isn't there is a bug in
      // the caller, not a silent no-op. A cross-owner attempt lands here too, and
      // deliberately reports the same "not found" rather than "not yours" — no
      // existence oracle for another tenant's ids.
      if (rows.length === 0) throw new Error(`no account ${ref.id}`);
      await this.audit(tx, {
        ownerId: ref.ownerId,
        action: 'account.tokens_updated',
        connectedAccountId: ref.id,
        detail: { status: patch.status },
      });
    });
  }

  async rename(ref: AccountRef, alias: string): Promise<void> {
    try {
      await this.withOwner(ref.ownerId, async (tx) => {
        const rows = await tx
          .update(connectedAccounts)
          .set({ alias, updatedAt: new Date() })
          .where(
            and(
              eq(connectedAccounts.id, ref.id),
              eq(connectedAccounts.ownerId, ref.ownerId),
              this.live,
            ),
          )
          .returning({ id: connectedAccounts.id, provider: connectedAccounts.provider });

        // The same "not found" for a missing, foreign or disconnected row.
        const row = rows[0];
        if (!row) throw new Error(`no account ${ref.id}`);
        // The earlier name is on the `account.connected` (or previous
        // `account.renamed`) row with the same account id.
        await this.audit(tx, {
          ownerId: ref.ownerId,
          action: 'account.renamed',
          provider: row.provider,
          alias,
          connectedAccountId: ref.id,
        });
      });
    } catch (err) {
      throw asUniqueViolation(err) ?? err;
    }
  }

  async setWriteMode(ref: AccountRef, mode: WriteMode): Promise<void> {
    await this.withOwner(ref.ownerId, async (tx) => {
      const rows = await tx
        .update(connectedAccounts)
        .set({ writeMode: mode, updatedAt: new Date() })
        .where(
          and(
            eq(connectedAccounts.id, ref.id),
            eq(connectedAccounts.ownerId, ref.ownerId),
            this.live,
          ),
        )
        .returning({
          id: connectedAccounts.id,
          provider: connectedAccounts.provider,
          alias: connectedAccounts.alias,
        });

      // The same "not found" for a missing, foreign or disconnected row.
      const row = rows[0];
      if (!row) throw new Error(`no account ${ref.id}`);
      await this.audit(tx, {
        ownerId: ref.ownerId,
        action: 'account.write_mode_set',
        provider: row.provider,
        alias: row.alias,
        connectedAccountId: ref.id,
        detail: { writeMode: mode },
      });
    });
  }

  async disconnect(ref: AccountRef): Promise<void> {
    return this.withOwner(ref.ownerId, async (tx) => {
      const rows = await tx
        .update(connectedAccounts)
        .set({
          deletedAt: new Date(),
          status: 'revoked',
          // Drop the ciphertext as well as hiding the row: keeping a usable
          // credential for an account the user disconnected serves nothing, and
          // the audit trail is the row itself, not its secrets.
          encAccessToken: null,
          encRefreshToken: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(connectedAccounts.id, ref.id),
            eq(connectedAccounts.ownerId, ref.ownerId),
            this.live,
          ),
        )
        .returning({ id: connectedAccounts.id });

      if (rows.length === 0) throw new Error(`no account ${ref.id}`);
      // In the same transaction as the shred. A disconnect that erased the
      // credential but left no record of having done so is the one event this log
      // most needs to contain.
      await this.audit(tx, {
        ownerId: ref.ownerId,
        action: 'account.disconnected',
        connectedAccountId: ref.id,
      });
    });
  }
}

/**
 * In-memory AccountDirectory for tests. Enforces the same owner-scoped
 * uniqueness as the real Postgres schema — unique (owner, provider, alias) and
 * unique (owner, provider, provider_account_id) — so isolation and reconnect
 * behavior can be proven without a database.
 */

import type {
  AccountDirectory,
  AccountRecord,
  AccountRef,
  AccountStatus,
  AccountStore,
  AccountTokenPatch,
  AliasKey,
  NewAccount,
  RefreshCommit,
  StoredAccount,
  WriteMode,
} from '@roster/core-domain';

/**
 * The refresher-only columns, which `StoredAccount` does not carry because no
 * owner-scoped caller has any use for them.
 */
interface RefreshFields {
  refreshExpiresAt: number | null;
  refreshLeaseUntil: number | null;
}

const UNCLAIMABLE: readonly AccountStatus[] = ['needs_reauth', 'revoked', 'verify_needed'];

export class InMemoryAccountDirectory implements AccountDirectory {
  private readonly rows = new Map<string, StoredAccount>();
  /** Refresher-only column values, keyed by row id. */
  private readonly refreshFields = new Map<string, RefreshFields>();
  /**
   * Soft-delete marker, mirroring `deleted_at`. Held beside the row rather than
   * on it because StoredAccount is the live projection and deliberately has no
   * deletedAt field — but every read below must filter on it, or this double
   * would keep resolving accounts Postgres has already stopped returning.
   */
  private readonly deleted = new Set<string>();
  private seq = 0;

  private live(): StoredAccount[] {
    return [...this.rows.entries()].filter(([id]) => !this.deleted.has(id)).map(([, r]) => r);
  }

  async findByAlias(key: AliasKey): Promise<StoredAccount | undefined> {
    const hit = this.live().find(
      (r) => r.ownerId === key.ownerId && r.provider === key.provider && r.alias === key.alias,
    );
    return hit ? { ...hit } : undefined;
  }

  async findByProviderAccount(
    ownerId: string,
    provider: string,
    providerAccountId: string,
  ): Promise<StoredAccount | undefined> {
    const hit = this.live().find(
      (r) =>
        r.ownerId === ownerId &&
        r.provider === provider &&
        r.providerAccountId === providerAccountId,
    );
    return hit ? { ...hit } : undefined;
  }

  async listByOwner(ownerId: string): Promise<StoredAccount[]> {
    return this.live()
      .filter((r) => r.ownerId === ownerId)
      .map((r) => ({ ...r }))
      .sort((a, b) => a.alias.localeCompare(b.alias));
  }

  async insert(account: NewAccount): Promise<StoredAccount> {
    if (await this.findByAlias(account)) {
      throw new Error('unique violation: (owner, provider, alias)');
    }
    if (
      await this.findByProviderAccount(account.ownerId, account.provider, account.providerAccountId)
    ) {
      throw new Error('unique violation: (owner, provider, provider_account_id)');
    }
    const row: StoredAccount = {
      id: `acct_${++this.seq}`,
      ...account,
      tokenVersion: 1,
      status: 'active',
      writeMode: 'ask',
    };
    this.rows.set(row.id, row);
    this.refreshFields.set(row.id, { refreshExpiresAt: null, refreshLeaseUntil: null });
    return { ...row };
  }

  /**
   * The same rows, seen through the refresher's port.
   *
   * A VIEW, not a second store. In Postgres both ports read one table, so a
   * refresh commit is immediately visible to the next `findByAlias`; two
   * independent doubles would let an on-demand refresh "succeed" against data
   * the resolver cannot see, and the test would pass while production could not
   * possibly work. Anything exercising refresh must go through this.
   */
  asRefreshStore(): AccountStore {
    return {
      claimDue: async (now, leaseMs, limit) => {
        const due = [...this.rows.values()]
          .filter((r) => {
            const due = r.nextRefreshDueAt;
            return due !== null && due <= now && this.claimable(r, now);
          })
          .sort((a, b) => (a.nextRefreshDueAt ?? 0) - (b.nextRefreshDueAt ?? 0))
          .slice(0, limit);
        return due.map((r) => this.lease(r, now, leaseMs));
      },

      claimOne: async (id, now, leaseMs) => {
        const row = this.rows.get(id);
        if (!row || !this.claimable(row, now)) return null;
        return this.lease(row, now, leaseMs);
      },

      commitRefresh: async (id, patch: RefreshCommit) => {
        const row = this.rows.get(id);
        if (!row) throw new Error(`no account ${id}`);
        if (patch.tokenVersion !== row.tokenVersion + 1) {
          throw new Error(`token_version conflict on ${id}`);
        }
        row.encAccessToken = patch.encAccessToken;
        row.encRefreshToken = patch.encRefreshToken;
        row.kmsKeyVersion = patch.kmsKeyVersion;
        row.tokenVersion = patch.tokenVersion;
        row.accessExpiresAt = patch.accessExpiresAt;
        row.nextRefreshDueAt = patch.nextRefreshDueAt;
        row.status = patch.status;
        this.refreshFields.set(id, {
          refreshExpiresAt: patch.refreshExpiresAt,
          refreshLeaseUntil: null,
        });
      },

      // Only affects a row this caller claimed — see PostgresAccountStore for
      // why a stale worker must not overwrite a newer outcome.
      markStatus: async (id, status) => {
        const row = this.rows.get(id);
        if (!row) throw new Error(`no account ${id}`);
        if (row.status !== 'refreshing') return;
        row.status = status;
        const fields = this.fields(id);
        this.refreshFields.set(id, { ...fields, refreshLeaseUntil: null });
      },
    };
  }

  private fields(id: string): RefreshFields {
    return this.refreshFields.get(id) ?? { refreshExpiresAt: null, refreshLeaseUntil: null };
  }

  private claimable(row: StoredAccount, now: number): boolean {
    if (this.deleted.has(row.id)) return false;
    if (row.encRefreshToken === null) return false;
    if (UNCLAIMABLE.includes(row.status)) return false;
    const lease = this.fields(row.id).refreshLeaseUntil;
    return lease === null || lease < now;
  }

  private lease(row: StoredAccount, now: number, leaseMs: number): AccountRecord {
    row.status = 'refreshing';
    this.refreshFields.set(row.id, {
      ...this.fields(row.id),
      refreshLeaseUntil: now + leaseMs,
    });
    return {
      id: row.id,
      ownerId: row.ownerId,
      provider: row.provider,
      alias: row.alias,
      providerAccountId: row.providerAccountId,
      encRefreshToken: row.encRefreshToken as string,
      encAccessToken: row.encAccessToken,
      kmsKeyVersion: row.kmsKeyVersion,
      tokenVersion: row.tokenVersion,
      accessExpiresAt: row.accessExpiresAt ?? 0,
      refreshExpiresAt: this.fields(row.id).refreshExpiresAt,
      nextRefreshDueAt: row.nextRefreshDueAt ?? 0,
      status: row.status,
      refreshLeaseUntil: this.fields(row.id).refreshLeaseUntil,
    };
  }

  async disconnect(ref: AccountRef): Promise<void> {
    const row = this.rows.get(ref.id);
    if (!row || row.ownerId !== ref.ownerId || this.deleted.has(ref.id)) {
      throw new Error(`no account ${ref.id}`);
    }
    this.deleted.add(ref.id);
    row.status = 'revoked';
    row.encAccessToken = null;
    row.encRefreshToken = null;
  }

  async rename(ref: AccountRef, alias: string): Promise<void> {
    const row = this.rows.get(ref.id);
    if (!row || row.ownerId !== ref.ownerId || this.deleted.has(ref.id)) {
      throw new Error(`no account ${ref.id}`);
    }
    const taken = await this.findByAlias({ ownerId: ref.ownerId, provider: row.provider, alias });
    if (taken && taken.id !== row.id) {
      throw new Error('unique violation: (owner, provider, alias)');
    }
    row.alias = alias;
  }

  async setWriteMode(ref: AccountRef, mode: WriteMode): Promise<void> {
    const row = this.rows.get(ref.id);
    if (!row || row.ownerId !== ref.ownerId || this.deleted.has(ref.id)) {
      throw new Error(`no account ${ref.id}`);
    }
    row.writeMode = mode;
  }

  async updateTokens(ref: AccountRef, patch: AccountTokenPatch): Promise<void> {
    const row = this.rows.get(ref.id);
    // Owner mismatch reports the same "not found" as a missing row, matching
    // Postgres — a cross-tenant write must not become an existence oracle.
    if (!row || row.ownerId !== ref.ownerId || this.deleted.has(ref.id)) {
      throw new Error(`no account ${ref.id}`);
    }
    row.encAccessToken = patch.encAccessToken;
    row.encRefreshToken = patch.encRefreshToken;
    row.accessExpiresAt = patch.accessExpiresAt;
    row.nextRefreshDueAt = patch.nextRefreshDueAt;
    row.kmsKeyVersion = patch.kmsKeyVersion;
    row.scopes = patch.scopes;
    row.status = patch.status;
    row.tokenVersion += 1;
  }
}

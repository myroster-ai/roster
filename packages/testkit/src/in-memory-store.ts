/**
 * In-memory AccountStore for tests. Models the single-flight lease and the
 * optimistic token_version guard exactly like the real Postgres lease pattern
 * so the refresher can be proven without a database.
 */

import type {
  AccountRecord,
  AccountStatus,
  AccountStore,
  RefreshCommit,
} from '@roster/core-domain';

const TERMINAL_STATUSES: AccountStatus[] = ['needs_reauth', 'revoked', 'verify_needed'];

export class InMemoryAccountStore implements AccountStore {
  private readonly records = new Map<string, AccountRecord>();

  seed(rec: AccountRecord): void {
    this.records.set(rec.id, { ...rec });
  }

  get(id: string): AccountRecord | undefined {
    const r = this.records.get(id);
    return r ? { ...r } : undefined;
  }

  all(): AccountRecord[] {
    return [...this.records.values()].map((r) => ({ ...r }));
  }

  async claimDue(now: number, leaseMs: number, limit: number): Promise<AccountRecord[]> {
    const due = [...this.records.values()]
      .filter((r) => r.nextRefreshDueAt <= now && this.claimable(r, now))
      .sort((a, b) => a.nextRefreshDueAt - b.nextRefreshDueAt)
      .slice(0, limit);

    for (const r of due) this.lease(r, now, leaseMs);
    return due.map((r) => ({ ...r }));
  }

  /**
   * On-demand claim of one account, ignoring `nextRefreshDueAt` — the caller
   * already knows the token is stale, and on this path the scheduler's schedule
   * is not the question.
   */
  async claimOne(id: string, now: number, leaseMs: number): Promise<AccountRecord | null> {
    const r = this.records.get(id);
    if (!r || !this.claimable(r, now)) return null;
    this.lease(r, now, leaseMs);
    return { ...r };
  }

  /** Free to claim: not terminal, and not already leased by a live holder. */
  private claimable(r: AccountRecord, now: number): boolean {
    return (
      !TERMINAL_STATUSES.includes(r.status) &&
      (r.refreshLeaseUntil === null || r.refreshLeaseUntil < now)
    );
  }

  private lease(r: AccountRecord, now: number, leaseMs: number): void {
    r.status = 'refreshing';
    r.refreshLeaseUntil = now + leaseMs;
  }

  async commitRefresh(id: string, patch: RefreshCommit): Promise<void> {
    const r = this.records.get(id);
    if (!r) throw new Error(`no account ${id}`);
    // Optimistic concurrency: the new version must be exactly +1 from stored.
    if (patch.tokenVersion !== r.tokenVersion + 1) {
      throw new Error(`token_version conflict on ${id}`);
    }
    r.encAccessToken = patch.encAccessToken;
    r.encRefreshToken = patch.encRefreshToken;
    r.kmsKeyVersion = patch.kmsKeyVersion;
    r.tokenVersion = patch.tokenVersion;
    r.accessExpiresAt = patch.accessExpiresAt;
    r.refreshExpiresAt = patch.refreshExpiresAt;
    r.nextRefreshDueAt = patch.nextRefreshDueAt;
    r.status = patch.status;
    r.refreshLeaseUntil = null;
  }

  /**
   * Only affects a row this caller claimed — see PostgresAccountStore.markStatus
   * for why. A row that is no longer `refreshing` has already been finalised by
   * whoever replaced us, and their outcome wins.
   */
  // `errorClass` is accepted (and ignored) so the signature matches the port —
  // omitting it still satisfies the interface but makes the concrete class
  // reject a call the real store accepts.
  async markStatus(id: string, status: AccountStatus, _errorClass?: string): Promise<void> {
    const r = this.records.get(id);
    if (!r) throw new Error(`no account ${id}`);
    if (r.status !== 'refreshing') return;
    r.status = status;
    r.refreshLeaseUntil = null;
  }
}

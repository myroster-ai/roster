/**
 * Ports (interfaces) for the refresher. Kept dependency-free so core-domain
 * stays pure — implementations (vault, DB, providers) live outside.
 *
 * The encrypted refresh token is an opaque string (JSON of a vault EncPayload)
 * so this module never imports the vault.
 */

import type { AccountStatus } from './types';

/** One account as the refresher sees it. Times are epoch ms. */
export interface AccountRecord {
  id: string;
  ownerId: string;
  provider: string;
  alias: string;
  /** The provider's id for the account. Part of what each token is encrypted against. */
  providerAccountId: string;
  /** Opaque: JSON of the vault EncPayload. Never plaintext. */
  encRefreshToken: string;
  /**
   * The current access token, also opaque ciphertext. The refresher never reads
   * it — it is here so a record is a faithful view of the row, and so a test can
   * assert that a refresh actually replaced it.
   */
  encAccessToken: string | null;
  kmsKeyVersion: string;
  tokenVersion: number;
  accessExpiresAt: number;
  refreshExpiresAt: number | null;
  nextRefreshDueAt: number;
  status: AccountStatus;
  refreshLeaseUntil: number | null;
}

/** Result of a provider token refresh. refreshToken is set only when rotated. */
export interface RefreshResult {
  accessToken: string;
  accessExpiresAt: number;
  refreshToken?: string;
  refreshExpiresAt?: number | null;
}

export interface ProviderClient {
  refresh(refreshToken: string): Promise<RefreshResult>;
}

/** What commitRefresh persists atomically after a successful refresh. */
export interface RefreshCommit {
  /**
   * The NEW access token, envelope-encrypted.
   *
   * Present because leaving it out made a successful refresh useless: the commit
   * moved `accessExpiresAt` forward while `enc_access_token` still held the
   * expired token, so the account looked fresh and every subsequent call injected
   * a dead credential. Nothing caught it, because the refresher's own tests only
   * ever assert on the refresh token — the access token had no reader.
   */
  encAccessToken: string;
  encRefreshToken: string;
  kmsKeyVersion: string;
  /** Expected new token_version (optimistic-concurrency guard). */
  tokenVersion: number;
  accessExpiresAt: number;
  refreshExpiresAt: number | null;
  nextRefreshDueAt: number;
  status: AccountStatus;
}

/**
 * Account persistence port. `claimDue` and `claimOne` are the single-flight
 * lease: each must atomically mark a row 'refreshing' with a lease so the
 * scheduler and an on-demand refresh can never both spend the same rotating
 * refresh token.
 */
export interface AccountStore {
  claimDue(now: number, leaseMs: number, limit: number): Promise<AccountRecord[]>;
  /**
   * Claim ONE account by id for an on-demand refresh, ignoring whether the
   * scheduler considers it due.
   *
   * Returns null when the row is already leased, is terminal, or holds no
   * refresh token — i.e. "someone else is on it, or nobody can be". A null is
   * not an error: the caller waits for the holder rather than racing it, because
   * two concurrent refreshes of a rotating provider invalidate each other and
   * brick the account. That is the failure mode this whole port exists to
   * prevent, so on-demand goes through the same lease rather than around it.
   */
  claimOne(id: string, now: number, leaseMs: number): Promise<AccountRecord | null>;
  commitRefresh(id: string, patch: RefreshCommit): Promise<void>;
  markStatus(id: string, status: AccountStatus, errorClass?: string): Promise<void>;
}

/**
 * Thrown when a refresh outcome is UNKNOWN (e.g. a network timeout after the
 * request may have been processed). For rotating providers this must NOT be
 * treated as needs_reauth — the token may have rotated server-side. Route to
 * `verify_needed` instead.
 */
export class AmbiguousRefreshError extends Error {
  readonly ambiguous = true;
}

export function isAmbiguousError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'ambiguous' in err &&
    (err as { ambiguous?: unknown }).ambiguous === true
  );
}

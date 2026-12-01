/**
 * Owner-scoped directory of connected accounts — the read/write port behind
 * "connect once, drive by alias". Pure interface; the real implementation is
 * Postgres (RLS-scoped), tests use an in-memory one.
 *
 * SECURITY INVARIANT: every lookup is scoped by `ownerId`, which the caller
 * derives ONLY from the verified outer token — never from a model-supplied
 * alias/account id. This is the cross-tenant IDOR boundary.
 *
 * Encrypted material is opaque JSON of a vault EncPayload; this module never
 * imports the vault and never sees plaintext.
 */

import type { AccountStatus, AliasKey, WriteMode } from './types';

export interface StoredAccount {
  id: string;
  ownerId: string;
  provider: string;
  alias: string;
  providerAccountId: string;
  accountEmail: string | null;
  scopes: string[];
  /** Opaque JSON of a vault EncPayload; null when never set / disconnected. */
  encAccessToken: string | null;
  encRefreshToken: string | null;
  /**
   * Epoch ms; null means the access token does not expire.
   *
   * "e.g. Linear" used to be written here as the example. It was wrong — Linear
   * issues 24-hour access tokens — and the belief that some provider in use
   * needed no expiry tracking is most of why live accounts died overnight. A genuinely
   * non-expiring credential does exist (a personal `lin_api_` key), but it
   * arrives through the dev seed, not the OAuth flow.
   */
  accessExpiresAt: number | null;
  /** Epoch ms the scheduler should next consider this account; null = never. */
  nextRefreshDueAt: number | null;
  kmsKeyVersion: string;
  tokenVersion: number;
  status: AccountStatus;
  /** What Roster may do on this account. New accounts start at 'ask'. */
  writeMode: WriteMode;
}

/** Fields to create a new connected account (secrets pre-encrypted). */
export interface NewAccount {
  ownerId: string;
  provider: string;
  alias: string;
  providerAccountId: string;
  accountEmail: string | null;
  scopes: string[];
  encAccessToken: string | null;
  encRefreshToken: string | null;
  accessExpiresAt: number | null;
  /**
   * When the scheduler should first consider this account, or null for a token
   * that never expires.
   *
   * Written at connect time because the refresher selects on this column, and a
   * NULL is never `<= now`. Leaving it unset meant every freshly connected
   * account was invisible to the scheduler for its whole life — the row looked
   * healthy, and the account simply died when its access token ran out.
   */
  nextRefreshDueAt: number | null;
  kmsKeyVersion: string;
}

/** Token fields updated on reconnect / refresh (secrets pre-encrypted). */
export interface AccountTokenPatch {
  encAccessToken: string | null;
  encRefreshToken: string | null;
  accessExpiresAt: number | null;
  nextRefreshDueAt: number | null;
  kmsKeyVersion: string;
  scopes: string[];
  status: AccountStatus;
}

/**
 * Non-secret projection safe to hand to the model and to logs. Deliberately
 * carries NO token fields — a canary test asserts token shapes never appear
 * here.
 */
export interface AccountSummary {
  provider: string;
  alias: string;
  accountEmail: string | null;
  scopes: string[];
  status: AccountStatus;
  writeMode: WriteMode;
}

/**
 * Identifies one row for a write. Carries the owner as well as the id so a
 * write cannot cross tenants even if a caller obtains an id belonging to someone
 * else — an object rather than two positional strings so the two can never be
 * swapped at a call site.
 */
export interface AccountRef {
  id: string;
  ownerId: string;
}

export interface AccountDirectory {
  findByAlias(key: AliasKey): Promise<StoredAccount | undefined>;
  findByProviderAccount(
    ownerId: string,
    provider: string,
    providerAccountId: string,
  ): Promise<StoredAccount | undefined>;
  listByOwner(ownerId: string): Promise<StoredAccount[]>;
  insert(account: NewAccount): Promise<StoredAccount>;
  /**
   * Owner-scoped by design. The refresher's separate `AccountStore` port
   * (see ports.ts) deliberately is NOT: it reaches rows through `claimDue`,
   * which sweeps across owners, and is isolated by running under its own
   * database role instead. Do not "fix" that one to match this.
   */
  updateTokens(ref: AccountRef, patch: AccountTokenPatch): Promise<void>;
  /**
   * Soft-delete: the row stays for audit, stops resolving, and — because the
   * uniqueness indexes are partial over `deleted_at IS NULL` — frees the alias
   * and the provider account to be connected again.
   *
   * Also nulls the stored ciphertext, which takes the wrapped DEK with it —
   * the row survives for audit, its secrets do not.
   *
   * Storage-level only. Revoking at the PROVIDER happens a layer up, before
   * this is called, because it needs both the decrypted token and connector
   * knowledge that this package has no business holding.
   *
   * Note the limit of the shred: the wrapped DEK lives inside the same payload
   * as the ciphertext, so erasing the column erases both together. That defeats
   * anyone reading the live database, but NOT a backup taken while the row was
   * intact — that copy still holds key and ciphertext side by side. Shredding
   * that survives backups needs the DEK stored apart from the data.
   */
  disconnect(ref: AccountRef): Promise<void>;
  /**
   * Give a live account a new alias. Nothing else changes: the row, the
   * provider account and the tokens stay, and the tokens are bound to the
   * provider account rather than to the alias, so they still decrypt.
   *
   * Owner-scoped like every write here. Throws a unique violation when the
   * owner already has that alias for this provider: the partial unique index
   * is the guard, as it is for `insert`.
   */
  rename(ref: AccountRef, alias: string): Promise<void>;
  /**
   * Set what Roster may do on a live account. Nothing else changes.
   * Owner-scoped like every write here; a missing, foreign or disconnected
   * row is the same "not found".
   */
  setWriteMode(ref: AccountRef, mode: WriteMode): Promise<void>;
}

export function toAccountSummary(a: StoredAccount): AccountSummary {
  return {
    provider: a.provider,
    alias: a.alias,
    accountEmail: a.accountEmail,
    scopes: a.scopes,
    status: a.status,
    writeMode: a.writeMode,
  };
}

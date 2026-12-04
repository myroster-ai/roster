/**
 * AccountService — the vault-backed resolver behind "drive an account by alias".
 *
 * Flow: (owner, provider, alias) → owner-scoped lookup →
 * decrypt → a FRESH access token, refreshing on demand when the cached access
 * token is stale. The owner id always comes from the verified caller, never
 * from model input, so alias "business" resolves to a different token for a
 * different owner — the multi-tenant isolation boundary.
 */

import { decryptToken, tokenBinding, type EncPayload, type KeyWrapper } from '@roster/vault';
import {
  toAccountSummary,
  type AccountDirectory,
  type AccountStatus,
  type AccountSummary,
  type AliasKey,
  type Clock,
  type StoredAccount,
  type WriteMode,
} from '@roster/core-domain';
import { AccountNotFoundError, AccountUnavailableError, AliasTakenError } from './errors';

/** Statuses from which no token may be issued. */
const UNUSABLE: readonly AccountStatus[] = ['needs_reauth', 'revoked', 'reauth_required_system'];

/** A resolved, ready-to-inject account. `accessToken` is a live secret. */
export interface ResolvedAccount {
  accountId: string;
  providerAccountId: string;
  accountEmail: string | null;
  scopes: string[];
  /** Read with the token, so a write is checked against the mode as it is now. */
  writeMode: WriteMode;
  accessToken: string;
}

/**
 * Refresh a stale account in place; resolves once the new token is persisted.
 *
 * IMPLEMENTATION CONTRACT: the implementation MUST go through the
 * refresher's single-flight lease. Two concurrent stale-token calls for the same
 * account must not both refresh a rotating provider, or one rotation invalidates
 * the other and bricks the account. Linear (non-expiring) never reaches this
 * path today, so no wired implementation ships in this PR.
 */
export type OnDemandRefresh = (account: StoredAccount) => Promise<void>;

export interface AccountServiceDeps {
  directory: AccountDirectory;
  wrapper: KeyWrapper;
  clock: Clock;
  /** Treat the access token as stale this long BEFORE its real expiry. */
  safetyMarginMs?: number;
  /** Optional on-demand refresh for expiring providers. */
  onDemandRefresh?: OnDemandRefresh;
}

export class AccountService {
  private readonly margin: number;

  constructor(private readonly deps: AccountServiceDeps) {
    this.margin = deps.safetyMarginMs ?? 30_000;
  }

  /** Non-secret account list for the current owner (for roster_list_accounts). */
  async listAccounts(ownerId: string): Promise<AccountSummary[]> {
    const rows = await this.deps.directory.listByOwner(ownerId);
    return rows.map(toAccountSummary);
  }

  /**
   * The id of the account an alias names now, or undefined. Nothing is
   * decrypted or refreshed.
   *
   * For checking, after a person approved an action on an alias, that the name
   * still belongs to the same account: a rename and a new connection can hand
   * the name to another one while the approval waits.
   */
  async accountIdOf(key: AliasKey): Promise<string | undefined> {
    return (await this.deps.directory.findByAlias(key))?.id;
  }

  /**
   * Decrypt the stored tokens so a caller can revoke them at the provider,
   * immediately before disconnecting.
   *
   * Deliberately does NOT refresh and does NOT check status:
   *  - refreshing would mint a NEW live credential seconds before destroying
   *    our record of it, which is the opposite of the intent;
   *  - an account marked `needs_reauth` locally may still hold a token the
   *    provider considers valid, and that is exactly the one worth revoking.
   *
   * A token that cannot be decrypted (e.g. wrapped under a rotated key) comes
   * back null rather than throwing: failing here would abort the disconnect and
   * leave the credential both stored AND live.
   */
  async tokensForRevocation(
    key: AliasKey,
  ): Promise<{ accessToken: string | null; refreshToken: string | null }> {
    const account = await this.deps.directory.findByAlias(key);
    if (!account) throw new AccountNotFoundError(key.provider, key.alias);
    return {
      accessToken: await this.tryDecrypt(account, 'access'),
      refreshToken: await this.tryDecrypt(account, 'refresh'),
    };
  }

  private async tryDecrypt(
    account: StoredAccount,
    field: 'access' | 'refresh',
  ): Promise<string | null> {
    const enc = field === 'access' ? account.encAccessToken : account.encRefreshToken;
    if (!enc) return null;
    try {
      return await decryptToken(
        this.deps.wrapper,
        JSON.parse(enc) as EncPayload,
        tokenBinding(account, field),
      );
    } catch {
      return null;
    }
  }

  /**
   * Disconnect one owner-scoped alias. Resolved by alias rather than by id, so a
   * caller never has to hold — or guess — a row id it should not know.
   *
   * This drops Roster's copy: the directory nulls the ciphertext, which takes
   * the wrapped DEK stored alongside it. Revoking at the PROVIDER is a separate
   * step the caller performs first (see `tokensForRevocation`) — the two are
   * kept apart because revocation needs connector knowledge this package
   * deliberately does not have.
   */
  async disconnect(key: AliasKey): Promise<{ provider: string; alias: string }> {
    const account = await this.deps.directory.findByAlias(key);
    if (!account) throw new AccountNotFoundError(key.provider, key.alias);
    await this.deps.directory.disconnect({ id: account.id, ownerId: key.ownerId });
    return { provider: account.provider, alias: account.alias };
  }

  /**
   * Give one owner-scoped account a new alias. The connection is untouched:
   * same provider account, same tokens, nothing to sign in to again.
   *
   * The name is checked here so the caller gets a clear answer, and again by
   * the database's unique index, which also covers two renames racing.
   */
  async rename(
    key: AliasKey,
    newAlias: string,
  ): Promise<{ provider: string; alias: string; previousAlias: string }> {
    const account = await this.deps.directory.findByAlias(key);
    if (!account) throw new AccountNotFoundError(key.provider, key.alias);
    const result = { provider: account.provider, alias: newAlias, previousAlias: account.alias };
    if (newAlias === account.alias) return result;
    if (await this.deps.directory.findByAlias({ ...key, alias: newAlias })) {
      throw new AliasTakenError(key.provider, newAlias);
    }
    try {
      await this.deps.directory.rename({ id: account.id, ownerId: key.ownerId }, newAlias);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('unique violation')) {
        throw new AliasTakenError(key.provider, newAlias);
      }
      throw err;
    }
    return result;
  }

  /**
   * Set what Roster may do on one owner-scoped account. The connection is
   * untouched: same tokens, nothing to approve at the provider again.
   */
  async setWriteMode(
    key: AliasKey,
    mode: WriteMode,
  ): Promise<{ provider: string; alias: string; writeMode: WriteMode; previous: WriteMode }> {
    const account = await this.deps.directory.findByAlias(key);
    if (!account) throw new AccountNotFoundError(key.provider, key.alias);
    if (account.writeMode !== mode) {
      await this.deps.directory.setWriteMode({ id: account.id, ownerId: key.ownerId }, mode);
    }
    return {
      provider: account.provider,
      alias: account.alias,
      writeMode: mode,
      previous: account.writeMode,
    };
  }

  /** Resolve a fresh access token for one owner-scoped alias. */
  async getAccessToken(key: AliasKey): Promise<ResolvedAccount> {
    let account = await this.deps.directory.findByAlias(key);
    if (!account) throw new AccountNotFoundError(key.provider, key.alias);
    this.assertUsable(account);

    if (this.isStale(account)) {
      account = await this.refreshAndReload(account, key);
    }

    if (!account.encAccessToken) {
      throw new AccountUnavailableError(key.provider, key.alias, 'no_token');
    }

    const accessToken = await decryptToken(
      this.deps.wrapper,
      JSON.parse(account.encAccessToken) as EncPayload,
      tokenBinding(account, 'access'),
    );
    return {
      accountId: account.id,
      providerAccountId: account.providerAccountId,
      accountEmail: account.accountEmail,
      scopes: account.scopes,
      writeMode: account.writeMode,
      accessToken,
    };
  }

  private assertUsable(account: StoredAccount): void {
    if (UNUSABLE.includes(account.status)) {
      throw new AccountUnavailableError(account.provider, account.alias, account.status);
    }
  }

  /** Stale = has an expiry and we're within the safety margin of it. */
  private isStale(account: StoredAccount): boolean {
    if (account.accessExpiresAt === null) return false;
    return this.deps.clock.now() >= account.accessExpiresAt - this.margin;
  }

  private async refreshAndReload(account: StoredAccount, key: AliasKey): Promise<StoredAccount> {
    if (!this.deps.onDemandRefresh) {
      throw new AccountUnavailableError(key.provider, key.alias, 'token_expired');
    }
    await this.deps.onDemandRefresh(account);
    const reloaded = await this.deps.directory.findByAlias(key);
    if (!reloaded) throw new AccountNotFoundError(key.provider, key.alias);
    this.assertUsable(reloaded);
    if (this.isStale(reloaded)) {
      throw new AccountUnavailableError(key.provider, key.alias, 'refresh_failed');
    }
    return reloaded;
  }
}

/**
 * ConnectService — the owner-scoped OAuth connect / reconnect flow.
 *
 * Encrypts the provider tokens through the vault (never stored plaintext) and
 * upserts the account, enforcing two identity rules:
 *  - reconnecting an existing alias must match the same `provider_account_id`
 *    (no silent identity swap under a stable name);
 *  - the same underlying provider account may not be connected twice under
 *    different aliases (mirrors the DB's (owner, provider, acct) unique index).
 */

import { encryptToken, tokenBinding, type KeyWrapper } from '@roster/vault';
import {
  DEFAULT_REFRESH_SAFETY_MARGIN_MS,
  nextRefreshDueAt,
  type AccountDirectory,
  type StoredAccount,
} from '@roster/core-domain';
import { DuplicateAccountError, IdentityMismatchError } from './errors';

/** The result of an upstream OAuth exchange (what the provider handed back). */
export interface OAuthTokenResult {
  providerAccountId: string;
  accountEmail: string | null;
  scopes: string[];
  accessToken: string;
  refreshToken?: string | null;
  /** Epoch ms; null for a non-expiring access token. */
  accessExpiresAt: number | null;
}

export interface ConnectRequest {
  ownerId: string;
  provider: string;
  alias: string;
  token: OAuthTokenResult;
}

export interface ConnectServiceDeps {
  directory: AccountDirectory;
  wrapper: KeyWrapper;
  /** How far before expiry the scheduler should pick this account up. */
  safetyMarginMs?: number;
}

export class ConnectService {
  private readonly margin: number;

  constructor(private readonly deps: ConnectServiceDeps) {
    this.margin = deps.safetyMarginMs ?? DEFAULT_REFRESH_SAFETY_MARGIN_MS;
  }

  /**
   * When the scheduler should first look at a newly stored token.
   *
   * A token with no expiry is never due — that is the honest value for a
   * genuinely non-expiring credential (a personal API key). It is also what made
   * the Linear failure invisible: the provider DID send `expires_in`, but nothing
   * here read it, so the column stayed NULL and the row was never selected.
   * Deriving it from the expiry the provider actually returned means a connector
   * mis-declaring its own longevity can no longer strand an account.
   */
  private dueAt(accessExpiresAt: number | null): number | null {
    return accessExpiresAt === null ? null : nextRefreshDueAt(accessExpiresAt, this.margin);
  }

  async connect(req: ConnectRequest): Promise<StoredAccount> {
    const { ownerId, provider, alias, token } = req;
    const { directory, wrapper } = this.deps;

    // Bound to the provider account, which is the same on the row this lands
    // in whichever branch below writes it: an update requires it to match.
    const account = { ownerId, provider, providerAccountId: token.providerAccountId };
    const encAccessToken = JSON.stringify(
      await encryptToken(wrapper, token.accessToken, tokenBinding(account, 'access')),
    );
    const encRefreshToken =
      token.refreshToken != null
        ? JSON.stringify(
            await encryptToken(wrapper, token.refreshToken, tokenBinding(account, 'refresh')),
          )
        : null;

    const existing = await directory.findByAlias({ ownerId, provider, alias });
    if (existing) {
      if (existing.providerAccountId !== token.providerAccountId) {
        throw new IdentityMismatchError(provider, alias);
      }
      await directory.updateTokens(
        { id: existing.id, ownerId },
        {
          encAccessToken,
          encRefreshToken,
          accessExpiresAt: token.accessExpiresAt,
          nextRefreshDueAt: this.dueAt(token.accessExpiresAt),
          kmsKeyVersion: wrapper.keyVersion,
          scopes: token.scopes,
          status: 'active',
        },
      );
      const reloaded = await directory.findByAlias({ ownerId, provider, alias });
      // Reload cannot miss: we just updated it under the same key.
      return reloaded as StoredAccount;
    }

    const dupe = await directory.findByProviderAccount(ownerId, provider, token.providerAccountId);
    if (dupe) throw new DuplicateAccountError(provider, dupe.alias);

    return directory.insert({
      ownerId,
      provider,
      alias,
      providerAccountId: token.providerAccountId,
      accountEmail: token.accountEmail,
      scopes: token.scopes,
      encAccessToken,
      encRefreshToken,
      accessExpiresAt: token.accessExpiresAt,
      nextRefreshDueAt: this.dueAt(token.accessExpiresAt),
      kmsKeyVersion: wrapper.keyVersion,
    });
  }
}

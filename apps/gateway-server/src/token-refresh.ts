/**
 * On-demand token refresh — the path that keeps "connect once, no
 * re-authentication" true between scheduler runs.
 *
 * Two pieces:
 *
 *  - `OAuthProviderClient` turns the refresher's `ProviderClient` port into a
 *    real RFC 6749 refresh_token exchange, against the endpoint DISCOVERY
 *    produced rather than one written into a connector.
 *  - `OnDemandRefresher` is what `AccountService.onDemandRefresh` calls when it
 *    finds a stale access token. It goes through the store's single-flight
 *    lease, which its contract has always required and no implementation
 *    previously honoured, because none existed.
 *
 * Why the lease is not optional here: Linear rotates refresh tokens on every
 * exchange. Two concurrent calls that both refresh spend the same refresh token
 * twice, and the second rotation invalidates the first — turning a busy account
 * into a dead one. So exactly one caller refreshes and the rest WAIT for it.
 */

import {
  refreshAccessToken,
  type DiscoveredProvider,
  type FetchLike,
  type RegisteredClient,
} from '@roster/oauth';
import {
  AmbiguousRefreshError,
  type AccountDirectory,
  type AccountStore,
  type Clock,
  type ProviderClient,
  type RefreshResult,
  type StoredAccount,
} from '@roster/core-domain';
import type { OnDemandRefresh } from '@roster/accounts';
import { refreshOne } from '@roster/refresher';
import type { KeyWrapper } from '@roster/vault';

/** Resolves the discovered endpoint + registered client for one provider. */
export type RefreshTargetLookup = (
  provider: string,
) => Promise<{ provider: DiscoveredProvider; client: RegisteredClient } | null>;

/**
 * Fallback access-token lifetime when a provider's refresh response omits
 * `expires_in`.
 *
 * The port requires a concrete expiry, so something must be chosen. One hour is
 * deliberately SHORT: it means "re-check soon", which costs an extra exchange at
 * worst. Assuming the opposite — that a missing expiry means a token lives
 * forever — is precisely the assumption this module exists to undo.
 */
const ASSUMED_ACCESS_TTL_MS = 60 * 60 * 1000;

/** True for the failures where the provider MAY still have rotated the token. */
function isTimeout(err: unknown): boolean {
  const name = err instanceof Error ? err.name : '';
  return name === 'TimeoutError' || name === 'AbortError';
}

/**
 * A `ProviderClient` that performs a real OAuth refresh_token exchange.
 *
 * One instance per provider, because the refresher keys its provider map by the
 * account's `provider` column.
 */
export class OAuthProviderClient implements ProviderClient {
  constructor(
    private readonly providerId: string,
    private readonly deps: {
      targetFor: RefreshTargetLookup;
      clock: Clock;
      fetchImpl?: FetchLike;
    },
  ) {}

  async refresh(refreshToken: string): Promise<RefreshResult> {
    const target = await this.deps.targetFor(this.providerId);
    if (!target) {
      // Terminal by wording, and on purpose: with no provider code, `classifyRefreshFailure` reads the
      // message, and there is no client registration to refresh with, so
      // retrying on a schedule would never help. The account needs reconnecting.
      throw new Error(
        `invalid_client: no stored OAuth client registration for "${this.providerId}"`,
      );
    }

    const now = this.deps.clock.now();
    let tokens;
    try {
      tokens = await refreshAccessToken(this.deps.fetchImpl ?? fetch, {
        provider: target.provider,
        client: target.client,
        refreshToken,
        now,
      });
    } catch (err) {
      // A timeout is NOT a failure — it is an unknown. The provider may have
      // processed the exchange and rotated the token, in which case flagging
      // needs_reauth would discard a credential that still works. Route it to
      // verify_needed instead.
      if (isTimeout(err)) {
        throw new AmbiguousRefreshError(`refresh timed out for "${this.providerId}"`);
      }
      // OAuthError carries the provider's own error code (invalid_grant and
      // friends) in `code`, which is what the terminal/transient classifier reads.
      throw err;
    }

    return {
      accessToken: tokens.accessToken,
      accessExpiresAt: tokens.accessExpiresAt ?? now + ASSUMED_ACCESS_TTL_MS,
      // Only set when the provider rotated. `refreshOne` carries the existing
      // token forward when this is undefined, so a non-rotating provider does
      // not get its refresh token nulled.
      refreshToken: tokens.refreshToken ?? undefined,
    };
  }
}

export interface OnDemandRefresherDeps {
  store: AccountStore;
  directory: AccountDirectory;
  providers: Map<string, ProviderClient>;
  wrapper: KeyWrapper;
  clock: Clock;
  safetyMarginMs: number;
  /** How long this refresh holds the row. */
  leaseMs?: number;
  /** How long a follower waits for the lease holder before giving up. */
  waitMs?: number;
  /** Follower poll interval. */
  pollMs?: number;
  /** Overridable so tests need not spend real time waiting. */
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_WAIT_MS = 15_000;
const DEFAULT_POLL_MS = 100;

export class OnDemandRefresher {
  private readonly leaseMs: number;
  private readonly waitMs: number;
  private readonly pollMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: OnDemandRefresherDeps) {
    this.leaseMs = deps.leaseMs ?? DEFAULT_LEASE_MS;
    this.waitMs = deps.waitMs ?? DEFAULT_WAIT_MS;
    this.pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /**
   * Refresh one stale account, or wait for whoever already is.
   *
   * Returns void either way: `AccountService` re-reads the account afterwards
   * and decides for itself whether the result is usable, so this never has to
   * report "did it work" — which also means a follower and a leader can share
   * one code path.
   */
  readonly run: OnDemandRefresh = async (account: StoredAccount): Promise<void> => {
    const claimed = await this.deps.store.claimOne(account.id, this.deps.clock.now(), this.leaseMs);

    if (!claimed) {
      // Either another refresh holds the lease, or the row is terminal. Both are
      // handled by waiting and letting the caller re-read: a terminal row will
      // still be stale afterwards and surface as the right error, rather than
      // being reported here as a refresh failure it is not.
      await this.waitForHolder(account);
      return;
    }

    await refreshOne(claimed, {
      store: this.deps.store,
      providers: this.deps.providers,
      wrapper: this.deps.wrapper,
      clock: this.deps.clock,
      safetyMarginMs: this.deps.safetyMarginMs,
    });
  };

  /**
   * Poll until the lease holder has committed a fresh token, or we give up.
   *
   * Polling the directory rather than the lease column deliberately: what a
   * caller needs is a usable token, and a released lease does not promise one —
   * the holder may have failed. Giving up silently is correct too, because the
   * caller's own staleness check is what ultimately decides.
   */
  private async waitForHolder(account: StoredAccount): Promise<void> {
    const key = { ownerId: account.ownerId, provider: account.provider, alias: account.alias };
    const deadline = this.deps.clock.now() + this.waitMs;

    while (this.deps.clock.now() < deadline) {
      await this.sleep(this.pollMs);
      const current = await this.deps.directory.findByAlias(key);
      if (!current) return;
      if (current.accessExpiresAt === null) return;
      if (current.accessExpiresAt - this.deps.safetyMarginMs > this.deps.clock.now()) return;
    }
  }
}

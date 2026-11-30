/**
 * The token refresher — the engine behind "no re-auth for a month".
 *
 * Rules:
 *  - Single-flight: every refresh (scheduled or on-demand) goes through the
 *    store's lease claim; two refreshes for one account never run at once.
 *  - Rotating-token atomicity: on success we persist the NEW refresh token
 *    (envelope-encrypted) with a bumped token_version before considering it done.
 *  - Status machine: terminal error → needs_reauth; ambiguous timeout →
 *    verify_needed; transient error → stay active and retry (never mass-flag).
 */

import {
  classifyRefreshFailure,
  isAmbiguousError,
  nextRefreshDueAt,
  type AccountRecord,
  type AccountStatus,
  type AccountStore,
  type Clock,
  type ProviderClient,
} from '@roster/core-domain';
import {
  decryptToken,
  encryptToken,
  tokenBinding,
  type EncPayload,
  type KeyWrapper,
} from '@roster/vault';

export interface RefresherDeps {
  store: AccountStore;
  providers: Map<string, ProviderClient>;
  wrapper: KeyWrapper;
  clock: Clock;
  /** Refresh this long before access-token expiry. */
  safetyMarginMs: number;
  /** How long a claimed account is leased to one worker. */
  leaseMs?: number;
  /** Max accounts per cycle. */
  batchLimit?: number;
  /** Deterministic jitter source (default: none). */
  jitter?: () => number;
}

export interface CycleSummary {
  claimed: number;
  refreshed: number;
  needsReauth: number;
  verifyNeeded: number;
  transient: number;
}

/** Refresh a single already-claimed account and persist the outcome. */
export async function refreshOne(rec: AccountRecord, deps: RefresherDeps): Promise<AccountStatus> {
  const provider = deps.providers.get(rec.provider);
  if (!provider) {
    await deps.store.markStatus(rec.id, 'needs_reauth', 'no_provider');
    return 'needs_reauth';
  }

  const refreshToken = await decryptToken(
    deps.wrapper,
    JSON.parse(rec.encRefreshToken) as EncPayload,
    tokenBinding(rec, 'refresh'),
  );

  let result;
  try {
    result = await provider.refresh(refreshToken);
  } catch (err) {
    // Ambiguous outcome: the token MAY have rotated server-side. Do not brick it.
    if (isAmbiguousError(err)) {
      await deps.store.markStatus(rec.id, 'verify_needed', 'ambiguous_timeout');
      return 'verify_needed';
    }
    if (classifyRefreshFailure(err) === 'terminal') {
      await deps.store.markStatus(rec.id, 'needs_reauth', 'terminal');
      return 'needs_reauth';
    }
    // Transient: leave active and let the next cycle retry with backoff.
    await deps.store.markStatus(rec.id, 'active', 'transient');
    return 'active';
  }

  // Success. Persist the new access token AND the (possibly rotated) refresh
  // token in one commit.
  //
  // Both, not just the refresh token: the access token is the credential every
  // request actually injects, and committing a later `accessExpiresAt` beside a
  // stale ciphertext produces an account that reports healthy and fails every
  // call. A provider that does NOT rotate returns no new refresh token, so the
  // existing one is carried forward rather than nulled.
  const newRefresh = result.refreshToken ?? refreshToken;
  const [encAccess, encNew] = await Promise.all([
    encryptToken(deps.wrapper, result.accessToken, tokenBinding(rec, 'access')).then((p) =>
      JSON.stringify(p),
    ),
    encryptToken(deps.wrapper, newRefresh, tokenBinding(rec, 'refresh')).then((p) =>
      JSON.stringify(p),
    ),
  ]);
  const jitter = deps.jitter ? deps.jitter() : 0;
  await deps.store.commitRefresh(rec.id, {
    encAccessToken: encAccess,
    encRefreshToken: encNew,
    kmsKeyVersion: deps.wrapper.keyVersion,
    tokenVersion: rec.tokenVersion + 1,
    accessExpiresAt: result.accessExpiresAt,
    refreshExpiresAt: result.refreshExpiresAt ?? rec.refreshExpiresAt,
    nextRefreshDueAt: nextRefreshDueAt(result.accessExpiresAt, deps.safetyMarginMs, jitter),
    status: 'active',
  });
  return 'active';
}

/** Claim all due accounts and refresh them. Safe to run concurrently/overlapping. */
export async function runRefreshCycle(deps: RefresherDeps): Promise<CycleSummary> {
  const leaseMs = deps.leaseMs ?? 2 * 60 * 1000;
  const limit = deps.batchLimit ?? 200;
  const claimed = await deps.store.claimDue(deps.clock.now(), leaseMs, limit);

  const summary: CycleSummary = {
    claimed: claimed.length,
    refreshed: 0,
    needsReauth: 0,
    verifyNeeded: 0,
    transient: 0,
  };

  for (const rec of claimed) {
    const status = await refreshOne(rec, deps);
    if (status === 'active') summary.refreshed += 1;
    else if (status === 'needs_reauth') summary.needsReauth += 1;
    else if (status === 'verify_needed') summary.verifyNeeded += 1;
  }
  return summary;
}

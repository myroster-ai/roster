/**
 * Pure token-refresh policy. No provider calls, no I/O — just the decisions.
 * This is the heart of the "no re-auth for a month" promise, kept testable.
 */

export type OAuthErrorClass = 'transient' | 'terminal';

/**
 * How far before expiry the SCHEDULER aims to refresh.
 *
 * Ten minutes is chosen against the shortest real window Roster has met:
 * Linear's access tokens live 24 hours (`expires_in: 86399`), so this refreshes
 * at 23h50m — late enough that a token is not churned needlessly, early enough
 * that a cron running every few minutes has many chances before the token dies.
 *
 * Deliberately much larger than AccountService's on-demand margin (30s). The two
 * are meant to differ: the scheduler should win the race in normal operation,
 * and the on-demand path is the safety net for when it has not run at all —
 * which is every deployment until the refresher ships as a cron service.
 */
export const DEFAULT_REFRESH_SAFETY_MARGIN_MS = 10 * 60 * 1000;

const TERMINAL_MARKERS = [
  'invalid_grant',
  'invalid_client',
  'unauthorized_client',
  'access_denied',
  'revoked',
];

/**
 * Classify a provider refresh error. Default is `transient` on purpose: a
 * provider blip must NOT mass-flag healthy accounts as needing reconnection.
 * Only explicit terminal signals flip an account toward needs_reauth.
 */
export function classifyOAuthError(codeOrMessage: string | number): OAuthErrorClass {
  const s = String(codeOrMessage).toLowerCase();
  return TERMINAL_MARKERS.some((m) => s.includes(m)) ? 'terminal' : 'transient';
}

export interface RefreshWindow {
  /** Epoch ms when the access token expires. */
  expiresAt: number;
  /** Current time (from a Clock). */
  now: number;
  /** Refresh this many ms BEFORE expiry (a fraction of the provider's window). */
  safetyMarginMs: number;
}

/** True when we should proactively refresh (before expiry, with margin). */
export function shouldRefresh({ expiresAt, now, safetyMarginMs }: RefreshWindow): boolean {
  return now >= expiresAt - safetyMarginMs;
}

/**
 * When the scheduler should next consider this account. Jitter spreads load so
 * thousands of tokens due at once don't stampede a provider's token endpoint.
 */
export function nextRefreshDueAt(expiresAt: number, safetyMarginMs: number, jitterMs = 0): number {
  return expiresAt - safetyMarginMs + jitterMs;
}

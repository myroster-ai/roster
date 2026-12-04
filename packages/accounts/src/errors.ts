/**
 * Typed account errors. Messages are safe for surfacing — they never include a
 * token or a raw provider payload.
 */

/** No account matches (owner, provider, alias). Also the cross-tenant miss. */
export class AccountNotFoundError extends Error {
  readonly code = 'account_not_found';
  constructor(provider: string, alias: string) {
    super(`No connected "${provider}" account with alias "${alias}"`);
    this.name = 'AccountNotFoundError';
  }
}

/** Why an account cannot be used, as the person would put it. */
const UNAVAILABLE_BECAUSE: Record<string, string> = {
  needs_reauth: 'the provider no longer accepts its sign-in',
  revoked: 'its access was withdrawn at the provider',
  reauth_required_system: 'Roster can no longer read its stored sign-in',
  no_token: 'it has no stored sign-in',
  token_expired: 'its sign-in expired and this Roster does not renew it',
};

/**
 * The account exists but cannot be used right now (needs_reauth/revoked/etc.).
 *
 * The message says why, in words a person or an assistant can read. What to
 * do about it depends on who is reading, so it is left to the caller: the
 * gateway tells an assistant which tool reconnects an account, and tells a
 * person on an approval page to ask their assistant. `needsReconnect` is false
 * only for `refresh_failed`, a renewal that did not go through while the
 * account is still marked usable, which may pass on its own.
 */
export class AccountUnavailableError extends Error {
  readonly code = 'account_unavailable';
  readonly needsReconnect: boolean;
  constructor(
    readonly provider: string,
    readonly alias: string,
    readonly status: string,
  ) {
    const needsReconnect = status !== 'refresh_failed';
    super(
      needsReconnect
        ? `Account "${alias}" (${provider}) needs connecting again: ` +
            `${UNAVAILABLE_BECAUSE[status] ?? status}.`
        : `Account "${alias}" (${provider}) could not be renewed just now.`,
    );
    this.name = 'AccountUnavailableError';
    this.needsReconnect = needsReconnect;
  }
}

/**
 * Reconnecting an existing alias with a DIFFERENT underlying provider account.
 * We refuse a silent identity swap under a stable name.
 */
export class IdentityMismatchError extends Error {
  readonly code = 'identity_mismatch';
  constructor(provider: string, alias: string) {
    super(
      `Alias "${alias}" (${provider}) is already bound to a different account; ` +
        `disconnect it before connecting a new one`,
    );
    this.name = 'IdentityMismatchError';
  }
}

/** The owner already has an account of this provider under the name asked for. */
export class AliasTakenError extends Error {
  readonly code = 'alias_taken';
  constructor(provider: string, alias: string) {
    super(`You already have a "${provider}" account named "${alias}". Choose another name.`);
    this.name = 'AliasTakenError';
  }
}

/** The same underlying provider account is already connected under another alias. */
export class DuplicateAccountError extends Error {
  readonly code = 'duplicate_account';
  constructor(
    provider: string,
    readonly existingAlias: string,
  ) {
    super(`This ${provider} account is already connected as "${existingAlias}"`);
    this.name = 'DuplicateAccountError';
  }
}

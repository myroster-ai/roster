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
 * The message is read by the assistant, mid-task, so it says what to do: the
 * only way back for these is to connect the account again under the same name,
 * which gives the person a link. `refresh_failed` (a renewal that did not go
 * through, while the account is still marked usable) may pass on its own, so
 * that one says to try again first.
 */
export class AccountUnavailableError extends Error {
  readonly code = 'account_unavailable';
  constructor(
    provider: string,
    alias: string,
    readonly status: string,
  ) {
    const reconnect =
      `call roster_connect_account with provider "${provider}" and alias "${alias}", and ` +
      `give the user the link it returns. Once they approve, "${alias}" works again under ` +
      `the same name; it must be the same ${provider} account as before.`;
    super(
      status === 'refresh_failed'
        ? `Account "${alias}" (${provider}) could not be renewed just now. Try again in a ` +
            `minute. If it keeps failing, ${reconnect}`
        : `Account "${alias}" (${provider}) needs reconnecting: ` +
            `${UNAVAILABLE_BECAUSE[status] ?? status}. To fix it, ${reconnect}`,
    );
    this.name = 'AccountUnavailableError';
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

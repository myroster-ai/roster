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

/** The account exists but cannot be used right now (needs_reauth/revoked/etc.). */
export class AccountUnavailableError extends Error {
  readonly code = 'account_unavailable';
  constructor(
    provider: string,
    alias: string,
    readonly status: string,
  ) {
    super(`Account "${alias}" (${provider}) is unavailable: ${status}`);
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

/**
 * PKCE (RFC 7636) and state generation.
 *
 * Every client Roster registers is public — Dynamic Client Registration issues
 * `token_endpoint_auth_method: "none"` — so PKCE is not a hardening extra here,
 * it is the only thing binding the authorization code to this exchange. S256
 * only: `plain` is never offered.
 */

import { createHash, randomBytes } from 'node:crypto';

export interface Pkce {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
}

/** 32 random bytes → 43-char base64url verifier, the RFC's recommended size. */
export function createPkce(): Pkce {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256' };
}

/**
 * Opaque, unguessable `state`. Never encodes owner or alias: anything carried
 * there comes back under the user's control, so the binding is held server-side
 * in the pending store and `state` is only ever a lookup key.
 *
 * There is deliberately no constant-time comparison helper here. One existed and
 * was never called — the store looks the state up by Map key, so the guarantee
 * the helper implied was not one the code actually made. 256 bits of entropy is
 * what makes the key unguessable; a timing-safe compare on a hash lookup would
 * be decoration.
 */
export function createState(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Verifying an OIDC ID token from a PROVIDER, to learn whose account was just
 * connected.
 *
 * This is a token Roster receives FROM Google (or any OIDC provider) at the end
 * of a connect, whose only job is answering "which account is this?". It is not
 * how callers authenticate TO Roster.
 *
 * WHY THIS EXISTS AT ALL. Roster's `IdentitySpec` could previously only answer
 * that by calling an upstream tool — Linear has `get_user`, so it worked.
 * Google's Gmail MCP exposes thirteen tools and not one of them reports the
 * signed-in user, so there is nothing to call. The identity has to come from the
 * ID token instead.
 *
 * WHY THE SIGNATURE IS CHECKED. Google states that an ID token received directly
 * from its token endpoint over HTTPS need not have its signature verified, and
 * that is a defensible reading here: Roster made the request itself, with its
 * own client credentials and PKCE verifier, over TLS. The check is done anyway,
 * for two reasons. The claim being extracted — `sub` — becomes the primary key
 * binding an alias to a provider account, so a wrong value silently attaches
 * somebody's mailbox to the wrong Roster row and nothing downstream would
 * notice. And "trust the transport" is a property of today's call path, not of
 * the type; a future refactor that accepted an ID token from anywhere else would
 * inherit the assumption without inheriting the reasoning.
 *
 * The machinery is reused rather than rebuilt: `IssuerKeyStore` already handles
 * JWKS fetching, key rotation, unknown-`kid` cooldown and negative caching, and
 * `TokenRejectedError` already carries the failure taxonomy.
 */

import { jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { assertAsymmetric, TokenRejectedError } from './issuer-keys';

/**
 * Asymmetric only, and RS256 first because it is what Google actually signs
 * with (`id_token_signing_alg_values_supported: ["RS256"]`).
 *
 * `assertAsymmetric` refuses HS* for the same reason it does on the other side:
 * verifying a symmetric signature requires the key that mints it, so accepting
 * one means either a shared secret in Roster's environment or the classic
 * confusion where a public key is used as an HMAC secret.
 */
const DEFAULT_ALGORITHMS = ['RS256', 'ES256'] as const;

export interface IdTokenPolicy {
  /**
   * The issuer, taken from DISCOVERY — never from the token being checked.
   * Reading it from the token would make the check circular.
   */
  issuer: string;
  /**
   * Our OAuth client id. An OIDC provider stamps `aud` with the client the
   * token was minted for, so this is what binds the token to Roster: without
   * it, an ID token issued to a different application at the same provider
   * would verify perfectly and identify a user we were never authorised for.
   */
  audience: string;
  /** The nonce sent on the authorize request, when one was sent. */
  nonce?: string;
  algorithms?: readonly string[];
  clockToleranceSec?: number;
}

export interface VerifiedIdToken {
  /**
   * The `sub` claim — the stable, never-reused account identifier.
   *
   * Google is explicit that this and not `email` is the primary key: "A Google
   * Account can have multiple email addresses at different points in time, but
   * the sub value is never changed." Keying on email would silently create a
   * duplicate account row the day somebody changes their address.
   */
  subject: string;
  /** Display only. May be absent, and may change over time. */
  email: string | null;
  emailVerified: boolean;
  /** Human label for the alias, e.g. the account's display name. */
  name: string | null;
  claims: JWTPayload;
}

/**
 * Additional issuer strings to accept, keyed by the discovered issuer.
 *
 * Google mints ID tokens whose `iss` is EITHER `https://accounts.google.com` or
 * the bare `accounts.google.com`, and says so in its own documentation. Both are
 * legitimate and the choice is not ours, so both are accepted for that issuer
 * and only that issuer. This is a narrow, per-issuer allowance rather than a
 * general relaxation of the comparison — accepting a scheme-less issuer
 * everywhere would weaken the check for providers that never do it.
 */
const ISSUER_ALIASES: Record<string, readonly string[]> = {
  'https://accounts.google.com': ['accounts.google.com'],
};

/**
 * The issuer strings a token's `iss` may legitimately carry, given what
 * DISCOVERY said the issuer is.
 *
 * Both slash forms are listed because jose compares `iss` byte-exactly against
 * this list, so stripping the slash from only our side turns a cosmetic
 * difference into a rejection. An issuer that publishes and mints the slashed
 * form — Auth0's is `https://TENANT.auth0.com/`, in the document and in every
 * token — would otherwise never verify. `sameIssuer` in `discovery.ts` already
 * treats one trailing slash as insignificant on BOTH sides; this is the same
 * rule applied where the comparison actually happens.
 */
function acceptedIssuers(issuer: string): string[] {
  const canonical = issuer.replace(/\/$/, '');
  return [...new Set([issuer, canonical, ...(ISSUER_ALIASES[canonical] ?? [])])];
}

export async function verifyIdToken(
  token: string,
  keys: JWTVerifyGetKey,
  policy: IdTokenPolicy,
): Promise<VerifiedIdToken> {
  const algorithms = policy.algorithms ?? DEFAULT_ALGORITHMS;
  assertAsymmetric(algorithms);

  if (!policy.audience) {
    // A blank audience would make jose skip the check entirely, so the token
    // would be accepted whoever it was minted for. Refuse rather than verify
    // something weaker than intended.
    throw new TokenRejectedError('audience', 'No client id to check the ID token audience against');
  }

  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, keys, {
      algorithms: [...algorithms],
      issuer: acceptedIssuers(policy.issuer),
      audience: policy.audience,
      clockTolerance: policy.clockToleranceSec ?? 60,
    }));
  } catch (err) {
    throw asIdTokenRejection(err);
  }

  // jose treats a missing `exp` as nothing to check. An identity assertion with
  // no expiry is one that stays replayable forever.
  if (typeof payload.exp !== 'number') {
    throw new TokenRejectedError('expired', 'ID token carries no exp claim');
  }

  // `aud` may name more than one client, and jose's audience option is
  // satisfied by MEMBERSHIP — so a token minted FOR somebody else that merely
  // lists Roster alongside them passes the check above. `azp` is the claim that
  // names the single client the token was actually authorized for, and OIDC
  // Core 3.1.3.7 requires checking it for exactly this reason.
  //
  // Both halves matter: a present `azp` naming another client is a token that
  // is not ours, and a multi-audience token with no `azp` at all leaves nothing
  // to tell the two apart.
  const azp = payload.azp;
  if (azp !== undefined && azp !== policy.audience) {
    throw new TokenRejectedError(
      'audience',
      'ID token names a different authorized party (azp) than this client',
    );
  }
  if (Array.isArray(payload.aud) && payload.aud.length > 1 && azp === undefined) {
    throw new TokenRejectedError(
      'audience',
      'ID token lists several audiences and carries no azp to bind it to this client',
    );
  }

  // Checked only when we sent one. Binds this token to THIS authorization
  // request, so a token captured from an earlier one cannot be substituted.
  if (policy.nonce !== undefined && payload.nonce !== policy.nonce) {
    throw new TokenRejectedError(
      'malformed',
      'ID token nonce does not match the authorization request',
    );
  }

  // Trimmed only to DECIDE whether there is a subject; the value stored is the
  // provider's verbatim. `sub` is opaque and provider-defined, and it becomes
  // the account's primary key — normalizing it is us editing somebody else's
  // identifier, which at best is a no-op and at worst collapses two accounts
  // into one row.
  const subject = typeof payload.sub === 'string' ? payload.sub : '';
  if (!subject.trim()) {
    // Without `sub` there is no identity, and falling back to email would key
    // the account on a mutable value — the exact mistake Google warns against.
    throw new TokenRejectedError('subject', 'ID token carries no sub claim');
  }

  const email = typeof payload.email === 'string' && payload.email ? payload.email : null;

  return {
    subject,
    email,
    // Absent means unverified. An unverified address is fine as a label and
    // must never be treated as proof of who someone is.
    emailVerified: payload.email_verified === true,
    name: typeof payload.name === 'string' && payload.name ? payload.name : null,
    claims: payload,
  };
}

/** jose error codes -> the shared taxonomy, with ID-token wording. */
function asIdTokenRejection(err: unknown): TokenRejectedError {
  // Thrown from inside the key store's getKey callback; must pass through
  // untranslated or an unknown-key failure would read as a bad signature.
  if (err instanceof TokenRejectedError) return err;

  const code = (err as { code?: string } | null)?.code;
  const claim = (err as { claim?: string } | null)?.claim;

  switch (code) {
    case 'ERR_JWT_EXPIRED':
      return new TokenRejectedError('expired', 'ID token has expired');
    case 'ERR_JOSE_ALG_NOT_ALLOWED':
      return new TokenRejectedError('algorithm', 'ID token is signed with a refused algorithm');
    case 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED':
      return new TokenRejectedError('signature', 'ID token signature did not verify');
    case 'ERR_JWKS_NO_MATCHING_KEY':
      return new TokenRejectedError('unknown_key', 'No published key matches this ID token');
    case 'ERR_JWT_CLAIM_VALIDATION_FAILED':
      if (claim === 'iss') return new TokenRejectedError('issuer', 'ID token came from elsewhere');
      if (claim === 'aud') {
        return new TokenRejectedError('audience', 'ID token was issued for a different client');
      }
      if (claim === 'nbf') {
        return new TokenRejectedError('not_yet_valid', 'ID token is not valid yet');
      }
      return new TokenRejectedError(
        'malformed',
        `ID token claim "${claim ?? 'unknown'}" is invalid`,
      );
    default:
      return new TokenRejectedError('malformed', 'ID token could not be parsed');
  }
}

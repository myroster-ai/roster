/**
 * Fetching and caching an issuer's public signing keys (JWKS).
 *
 * Used when Roster verifies a JWT it was handed by a provider — today, the OIDC
 * ID token that tells a connect flow whose account was just connected (see
 * `id-token.ts`). No Roster concepts appear here (no owners, no accounts).
 *
 * Three properties the rest of the system depends on:
 *
 *  1. Keys are fetched from the issuer's own JWKS, over the same hardened
 *     transport the connect flow uses (https-only, no redirect following,
 *     timeout). A key fetched over a followed redirect is a key an attacker
 *     chose.
 *  2. The algorithm allowlist is ours, never the token's. A JWT header names its
 *     own `alg`, so trusting it is how "alg: none" and HMAC-with-the-public-key
 *     confusion attacks work. Symmetric algorithms are refused outright — see
 *     `assertAsymmetric`.
 *  3. Every rejection carries a machine-readable REASON. Verification failures
 *     all look alike from outside, and a test asserting only "it was refused"
 *     passes just as happily when the URL was misspelt as when the signature
 *     was forged. The reason is what makes a test able to fail for the right
 *     cause.
 */

import { createLocalJWKSet, type JSONWebKeySet, type JWTVerifyGetKey } from 'jose';
import { assertFetchableUrl, fetchAuthServerMetadata, fetchHardenedJson } from './discovery';
import { OAuthError, type FetchLike } from './types';

/** Why a token was refused. Stable strings — logs and tests both key off these. */
export type TokenRejection =
  | 'malformed' // not a well-formed JWS at all
  | 'algorithm' // header `alg` outside our allowlist
  | 'signature' // did not verify against any of the issuer's keys
  | 'unknown_key' // `kid` matched nothing the issuer publishes
  | 'expired'
  | 'not_yet_valid'
  | 'issuer' // `iss` is not the issuer we trust
  | 'audience' // `aud` does not name the client we are
  | 'subject' // `sub` missing or unusable as an identity
  | 'keys_unavailable'; // the issuer's JWKS could not be fetched at all

/**
 * A refused token, with the reason separated from the prose.
 *
 * `message` is for logs. `reason` is for control flow and tests. Neither ever
 * contains the token: a rejected credential is still a credential, and the most
 * common way one reaches a log file is an error message that "helpfully"
 * echoes it back.
 */
export class TokenRejectedError extends Error {
  constructor(
    readonly reason: TokenRejection,
    message: string,
  ) {
    super(message);
    this.name = 'TokenRejectedError';
  }
}

/**
 * Symmetric JWS algorithms are refused before any token is seen.
 *
 * With HS256 the "verification key" is the signing key: anything able to check a
 * signature can also mint one. Allowing it would mean either a shared secret
 * sitting in Roster's environment, or the classic confusion where an RSA public
 * key is used as an HMAC secret. Neither is acceptable for a credential vault,
 * so the door is closed at configuration time rather than left to a runtime
 * check that a later refactor could drop.
 */
export function assertAsymmetric(algorithms: readonly string[]): void {
  const symmetric = algorithms.filter((alg) => alg.startsWith('HS'));
  if (symmetric.length) {
    throw new OAuthError(
      `Refusing symmetric JWS algorithm(s) ${symmetric.join(', ')}: verifying such a ` +
        `token requires the key that mints it. Only asymmetric algorithms ` +
        `(for example ES256 or RS256) are accepted.`,
    );
  }
}

export interface IssuerKeyStoreOptions {
  issuer: string;
  fetchImpl?: FetchLike;
  /** Refetch keys at most this often. Guards the issuer against a bogus-kid flood. */
  refetchCooldownMs?: number;
  /** Refetch keys after this long even if nothing looked wrong. */
  cacheTtlMs?: number;
  now?: () => number;
}

const DEFAULT_REFETCH_COOLDOWN_MS = 60_000;
const DEFAULT_CACHE_TTL_MS = 3_600_000;

/**
 * The issuer's public keys, fetched lazily and re-fetched on rotation.
 *
 * Two refresh triggers, for two different situations:
 *
 *  - A `kid` we have never seen means the issuer probably rotated. Refetch, but
 *    no more than once per cooldown: `kid` is attacker-chosen, so an
 *    unconditional refetch turns a stream of garbage tokens into a request
 *    amplifier pointed at the issuer (and stalls every real request behind it).
 *  - A TTL, so a key REVOKED by the issuer stops being accepted here within a
 *    bounded window rather than for the lifetime of the process.
 */
export class IssuerKeyStore {
  private jwks: JWTVerifyGetKey | null = null;
  private loadedAt = 0;
  private lastFetchAt = 0;
  /** When the most recent load FAILED; null when it succeeded (or never ran). The negative cache. */
  private lastFailureAt: number | null = null;
  /** In-flight load, shared so a burst of first requests makes one fetch, not N. */
  private inflight: Promise<void> | null = null;

  private readonly fetchImpl: FetchLike;
  private readonly cooldownMs: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(private readonly opts: IssuerKeyStoreOptions) {
    this.fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init));
    this.cooldownMs = opts.refetchCooldownMs ?? DEFAULT_REFETCH_COOLDOWN_MS;
    this.ttlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * jose calls this per verification. Shaped as `JWTVerifyGetKey` so it can be
   * handed straight to `jwtVerify` — bound, because jose invokes it detached.
   */
  readonly getKey: JWTVerifyGetKey = async (protectedHeader, token) => {
    const stale = this.now() - this.loadedAt > this.ttlMs;
    if (!this.jwks || stale) {
      // After a FAILED load, another is attempted at most once per cooldown;
      // joining one already in flight is always allowed (that is one fetch,
      // shared). Without this bound the unknown-kid path was rate-limited but
      // this one was not, so an issuer outage turned every incoming request
      // into an outbound fetch — request-rate amplification pointed at a
      // server that is already down, with every caller paying the fetch
      // timeout instead of failing fast. Keyed to lastFailureAt, NOT
      // lastFetchAt: a healthy issuer whose cache merely expired must be
      // refetched immediately, whatever the ttl/cooldown ratio. Cost: the
      // issuer's recovery is noticed at most one cooldown late.
      if (
        this.inflight ||
        this.lastFailureAt === null ||
        this.now() - this.lastFailureAt >= this.cooldownMs
      ) {
        await this.load();
      } else {
        throw new TokenRejectedError(
          'keys_unavailable',
          'Signing keys could not be fetched recently; deferring further attempts at the issuer',
        );
      }
    }

    const jwks = this.jwks;
    /* c8 ignore next */
    if (!jwks) throw new TokenRejectedError('keys_unavailable', 'No signing keys loaded');

    try {
      return await jwks(protectedHeader, token);
    } catch (err) {
      // Only an unknown `kid` is worth a second look; a signature that simply
      // does not match is not fixed by fetching the same keys again.
      if (!isNoMatchingKey(err)) throw err;
      if (this.now() - this.lastFetchAt < this.cooldownMs) {
        throw new TokenRejectedError(
          'unknown_key',
          `Token names a signing key the issuer does not publish (kid=${describeKid(protectedHeader.kid)})`,
        );
      }
      await this.load();
      const reloaded = this.jwks;
      /* c8 ignore next */
      if (!reloaded) throw new TokenRejectedError('keys_unavailable', 'No signing keys loaded');
      try {
        return await reloaded(protectedHeader, token);
      } catch (retryErr) {
        if (!isNoMatchingKey(retryErr)) throw retryErr;
        throw new TokenRejectedError(
          'unknown_key',
          `Token names a signing key the issuer does not publish (kid=${describeKid(protectedHeader.kid)})`,
        );
      }
    }
  };

  private async load(): Promise<void> {
    this.inflight ??= this.fetchKeys()
      .then(
        () => {
          this.lastFailureAt = null;
        },
        (err: unknown) => {
          // Stamped here, the one choke point every load goes through, so no
          // failure path inside fetchKeys can forget to arm the negative cache.
          this.lastFailureAt = this.now();
          throw err;
        },
      )
      .finally(() => {
        this.inflight = null;
      });
    await this.inflight;
  }

  private async fetchKeys(): Promise<void> {
    this.lastFetchAt = this.now();

    // The JWKS URI comes from the issuer's own RFC 8414 document rather than
    // being guessed from a path convention, and that document is required to
    // self-identify as this issuer — so a host answering on the issuer's behalf
    // cannot redirect key discovery elsewhere.
    let metadata;
    try {
      metadata = await fetchAuthServerMetadata(this.fetchImpl, this.opts.issuer, ['jwks_uri']);
    } catch (err) {
      throw new TokenRejectedError(
        'keys_unavailable',
        `Could not read authorization-server metadata for "${this.opts.issuer}": ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Provider-controlled URL: same bar as every other endpoint in this package.
    // Wrapped for the same reason the metadata fetch above is: a jwks_uri we
    // refuse to follow, or a JWKS endpoint that does not answer, is a failure
    // to RETRIEVE keys — not evidence about the presented token. Unwrapped,
    // these escaped as OAuthError, fell through asRejection's default to
    // `malformed`, and told a well-behaved client its perfectly good token was
    // invalid — the exact mistake `keys_unavailable` exists to avoid.
    let keys: JSONWebKeySet | null;
    try {
      assertFetchableUrl(metadata.jwks_uri, 'jwks_uri');
      keys = await fetchHardenedJson<JSONWebKeySet>(this.fetchImpl, metadata.jwks_uri);
    } catch (err) {
      if (err instanceof TokenRejectedError) throw err;
      throw new TokenRejectedError(
        'keys_unavailable',
        `Could not fetch signing keys for "${this.opts.issuer}": ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!keys?.keys?.length) {
      throw new TokenRejectedError(
        'keys_unavailable',
        `Issuer "${this.opts.issuer}" published no usable signing keys at ${metadata.jwks_uri}`,
      );
    }

    this.jwks = createLocalJWKSet(keys);
    this.loadedAt = this.now();
  }
}

/** jose signals "no key matched" with this code; everything else is a real failure. */
function isNoMatchingKey(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'ERR_JWKS_NO_MATCHING_KEY';
}

/** `kid` is attacker-controlled, so it is length-capped before reaching a log line. */
function describeKid(kid: unknown): string {
  return typeof kid === 'string' ? kid.slice(0, 64) : 'absent';
}

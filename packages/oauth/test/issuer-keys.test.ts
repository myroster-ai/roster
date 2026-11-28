/**
 * The issuer key store: where signing keys come from, and how often we ask.
 *
 * Driven through `verifyIdToken`, the one caller in the product, so each test
 * exercises the store the way a real connect does — a token arrives, the store
 * is asked for the key that signed it.
 *
 * Two disciplines carried through every case:
 *
 *  - Tokens are signed with a real generated key pair, never stubbed. A store
 *    that handed back the wrong key would pass a test built on fakes.
 *  - Failures are asserted by REASON, not merely "it threw". A fetch that failed
 *    and a signature that was forged both reject, and only the reason tells a
 *    test which one it is looking at.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { verifyIdToken } from '../src/id-token';
import { IssuerKeyStore, TokenRejectedError } from '../src/issuer-keys';
import type { FetchLike } from '../src/types';

const ISSUER = 'https://issuer.example.test/auth/v1';
const CLIENT_ID = 'roster-test-client';
const SUBJECT = 'user-1';

/**
 * Derived from jose rather than written as `CryptoKey`: that global lives in the
 * DOM lib, which this package does not include.
 */
type PrivateKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

let signingKey: PrivateKey;
let publicJwk: JWK;

beforeAll(async () => {
  const real = await generateKeyPair('ES256', { extractable: true });
  signingKey = real.privateKey;
  publicJwk = { ...(await exportJWK(real.publicKey)), alg: 'ES256', kid: 'key-1' };
});

/** Every request the fake issuer received, so tests can assert what was fetched. */
let fetched: string[] = [];

function fakeIssuer(opts: { jwksUri?: string } = {}): FetchLike {
  return async (url) => {
    fetched.push(url);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    // Served at the OIDC path only, NOT the RFC 8414 root form. Some issuers
    // publish just this one; if discovery only tried the root form, every token
    // would fail to verify for a reason that has nothing to do with the token.
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/oauth/authorize`,
        token_endpoint: `${ISSUER}/oauth/token`,
        jwks_uri: opts.jwksUri ?? `${ISSUER}/.well-known/jwks.json`,
      });
    }
    if (url === `${ISSUER}/.well-known/jwks.json`) return json({ keys: [publicJwk] });
    return new Response('not found', { status: 404 });
  };
}

async function mint(opts: { kid?: string } = {}): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid: opts.kid ?? 'key-1' })
    .setIssuer(ISSUER)
    .setAudience(CLIENT_ID)
    .setSubject(SUBJECT)
    .setIssuedAt()
    .setExpirationTime('3600s')
    .sign(signingKey);
}

const POLICY = { issuer: ISSUER, audience: CLIENT_ID, algorithms: ['ES256'] };

function verify(token: string, store: IssuerKeyStore) {
  return verifyIdToken(token, store.getKey, POLICY);
}

/** Verify and return the rejection reason, failing loudly if it was ACCEPTED. */
async function reasonFor(token: string, store: IssuerKeyStore): Promise<string> {
  try {
    await verify(token, store);
  } catch (err) {
    expect(err).toBeInstanceOf(TokenRejectedError);
    return (err as TokenRejectedError).reason;
  }
  throw new Error('Token was ACCEPTED — expected a rejection');
}

function jwksFetches(): number {
  return fetched.filter((u) => u.endsWith('jwks.json')).length;
}

describe('fetching the issuer keys', () => {
  it('finds the keys through the OIDC discovery document', async () => {
    fetched = [];
    const store = new IssuerKeyStore({ issuer: ISSUER, fetchImpl: fakeIssuer() });
    const verified = await verify(await mint(), store);
    expect(verified.subject).toBe(SUBJECT);
    expect(fetched).toContain(`${ISSUER}/.well-known/openid-configuration`);
  });

  it('fetches the keys once across many verifications', async () => {
    fetched = [];
    const store = new IssuerKeyStore({ issuer: ISSUER, fetchImpl: fakeIssuer() });
    const token = await mint();
    for (let i = 0; i < 5; i += 1) await verify(token, store);
    expect(jwksFetches()).toBe(1);
  });

  it('shares one fetch between verifications that start together', async () => {
    fetched = [];
    const store = new IssuerKeyStore({ issuer: ISSUER, fetchImpl: fakeIssuer() });
    const token = await mint();
    await Promise.all([verify(token, store), verify(token, store), verify(token, store)]);
    expect(jwksFetches()).toBe(1);
  });
});

describe('key fetching is hardened', () => {
  it('refuses a jwks_uri pointing at a private address', async () => {
    // An issuer is free to publish any jwks_uri. Following one to link-local
    // space turns token validation into a request-forgery primitive — the same
    // reasoning discovery.ts applies to authorize/token endpoints.
    fetched = [];
    const store = new IssuerKeyStore({
      issuer: ISSUER,
      fetchImpl: fakeIssuer({ jwksUri: 'https://169.254.169.254/latest/meta-data/' }),
    });
    // Refused as a failure to RETRIEVE keys, not as a verdict on the token: the
    // refusal is about the issuer's key discovery and says nothing about the
    // token that was presented.
    expect(await reasonFor(await mint(), store)).toBe('keys_unavailable');
    expect(fetched).not.toContain('https://169.254.169.254/latest/meta-data/');
  });

  it('names a key the issuer does not publish as unknown_key', async () => {
    fetched = [];
    const store = new IssuerKeyStore({ issuer: ISSUER, fetchImpl: fakeIssuer() });
    expect(await reasonFor(await mint({ kid: 'never-published' }), store)).toBe('unknown_key');
  });

  it('does not refetch keys on a flood of unknown key ids', async () => {
    // `kid` is attacker-chosen. An unconditional refetch would make junk tokens
    // an amplifier pointed at the issuer.
    fetched = [];
    const store = new IssuerKeyStore({ issuer: ISSUER, fetchImpl: fakeIssuer() });
    await verify(await mint(), store);
    const before = jwksFetches();
    for (let i = 0; i < 5; i += 1) {
      await verify(await mint({ kid: `junk-${i}` }), store).catch(() => undefined);
    }
    // One refetch is legitimate — the first unknown kid genuinely looks like
    // rotation. Five must not become five.
    expect(jwksFetches() - before).toBeLessThanOrEqual(1);
  });
});

describe('key RETRIEVAL failure is an outage, never a verdict on the token', () => {
  // Reporting an unreachable issuer as a bad token tells the caller to throw
  // away something that is very probably fine. Every failure to fetch must
  // therefore surface as `keys_unavailable`, whichever fetch it was.

  it('reports a JWKS endpoint that will not answer as unavailable', async () => {
    const metadataOnly = fakeIssuer();
    const impl: FetchLike = async (url, init) =>
      String(url).endsWith('jwks.json')
        ? new Response('boom', { status: 500 })
        : metadataOnly(url, init);
    const store = new IssuerKeyStore({ issuer: ISSUER, fetchImpl: impl });
    expect(await reasonFor(await mint(), store)).toBe('keys_unavailable');
  });

  it('attempts at most one key fetch per cooldown while the issuer is down', async () => {
    // Without the negative cache, an issuer outage turned every verification
    // into an outbound fetch — request-rate amplification pointed at a server
    // that is already down, each caller paying the fetch timeout.
    let now = 0;
    let calls = 0;
    const down: FetchLike = async () => {
      calls += 1;
      return new Response('down', { status: 503 });
    };
    const store = new IssuerKeyStore({ issuer: ISSUER, fetchImpl: down, now: () => now });
    const token = await mint();

    expect(await reasonFor(token, store)).toBe('keys_unavailable');
    const perLoad = calls; // however many URLs one load attempt tries
    expect(perLoad).toBeGreaterThan(0);

    // Four more callers inside the cooldown: all fail fast, none reach the issuer.
    for (let i = 0; i < 4; i += 1) {
      expect(await reasonFor(token, store)).toBe('keys_unavailable');
    }
    expect(calls).toBe(perLoad);

    // Past the cooldown, exactly one more attempt is spent.
    now = 60_001;
    expect(await reasonFor(token, store)).toBe('keys_unavailable');
    expect(calls).toBe(perLoad * 2);
  });

  it('notices the issuer recovering, one cooldown late at most', async () => {
    let now = 0;
    let up = false;
    const healthy = fakeIssuer();
    const flaky: FetchLike = async (url, init) =>
      up ? healthy(url, init) : new Response('down', { status: 503 });
    const store = new IssuerKeyStore({ issuer: ISSUER, fetchImpl: flaky, now: () => now });
    const token = await mint();

    expect(await reasonFor(token, store)).toBe('keys_unavailable');
    up = true;
    // Still inside the cooldown: the negative cache answers, not the issuer.
    expect(await reasonFor(token, store)).toBe('keys_unavailable');
    now = 60_001;
    expect((await verify(token, store)).subject).toBe(SUBJECT);
  });
});

/**
 * ID token verification.
 *
 * The value being extracted is `sub`, which becomes the primary key binding an
 * alias to a provider account. A wrong one silently attaches somebody's mailbox
 * to the wrong Roster row, and nothing downstream would notice — so every way
 * of getting a wrong one has a test here, not just the happy path.
 *
 * Tokens are signed with a real generated key pair rather than stubbed, so the
 * signature check is genuinely exercised: a "verifier" that never verifies
 * passes a test built on fakes.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { createLocalJWKSet } from 'jose';
import { verifyIdToken } from '../src/id-token';
import { TokenRejectedError } from '../src/issuer-keys';

const ISSUER = 'https://accounts.google.com';
const CLIENT_ID = '1234.apps.googleusercontent.com';
const SUB = '110169484474386276334';

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

let privateKey: SigningKey;
let otherPrivateKey: SigningKey;
let keys: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  const jwk = (await exportJWK(pair.publicKey)) as JWK;
  jwk.kid = 'test-key-1';
  jwk.alg = 'RS256';
  keys = createLocalJWKSet({ keys: [jwk] });

  // A second, unpublished key — signatures from it must not verify.
  const impostor = await generateKeyPair('RS256');
  otherPrivateKey = impostor.privateKey;
});

interface Claims {
  iss?: string;
  aud?: string | string[];
  sub?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  nonce?: string;
  exp?: number;
  [k: string]: unknown;
}

async function mint(over: Claims = {}, signWith: SigningKey = privateKey): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const { exp, ...rest } = {
    iss: ISSUER,
    aud: CLIENT_ID,
    sub: SUB,
    email: 'someone@example.com',
    email_verified: true,
    name: 'Some One',
    exp: now + 3600,
    ...over,
  };
  let jwt = new SignJWT(rest as Record<string, unknown>)
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
    .setIssuedAt(now);
  if (exp !== undefined) jwt = jwt.setExpirationTime(exp);
  return jwt.sign(signWith);
}

const policy = { issuer: ISSUER, audience: CLIENT_ID };

describe('a valid Google ID token', () => {
  it('yields sub as the identity', async () => {
    const v = await verifyIdToken(await mint(), keys, policy);
    expect(v.subject).toBe(SUB);
  });

  it('carries email and name as labels', async () => {
    const v = await verifyIdToken(await mint(), keys, policy);
    expect(v.email).toBe('someone@example.com');
    expect(v.emailVerified).toBe(true);
    expect(v.name).toBe('Some One');
  });

  it('treats an absent email_verified as NOT verified', async () => {
    // Absent must never read as proof. An unverified address is a label only.
    const v = await verifyIdToken(await mint({ email_verified: undefined }), keys, policy);
    expect(v.emailVerified).toBe(false);
  });

  it('accepts the scheme-less issuer Google also mints', async () => {
    // Google documents `iss` as either form. Both are legitimate and the choice
    // is not ours.
    const v = await verifyIdToken(await mint({ iss: 'accounts.google.com' }), keys, policy);
    expect(v.subject).toBe(SUB);
  });

  it('accepts a discovered issuer written with a trailing slash', async () => {
    const v = await verifyIdToken(await mint(), keys, {
      ...policy,
      issuer: 'https://accounts.google.com/',
    });
    expect(v.subject).toBe(SUB);
  });

  it('accepts a token whose iss carries the same trailing slash discovery did', async () => {
    // The case above only covers the half where the slash is on OUR side. An
    // issuer that publishes the slashed form mints it too — Auth0 does, in the
    // discovery document and in every token — and comparing a stripped policy
    // issuer against an unstripped `iss` rejects a perfectly valid token.
    const v = await verifyIdToken(await mint({ iss: 'https://accounts.google.com/' }), keys, {
      ...policy,
      issuer: 'https://accounts.google.com/',
    });
    expect(v.subject).toBe(SUB);
  });
});

describe('signature', () => {
  it('REFUSES a token signed by a key the issuer does not publish', async () => {
    // The whole point of verifying. Without it this token is indistinguishable
    // from a real one, and it can claim any sub it likes.
    const forged = await mint({ sub: 'attacker-controlled' }, otherPrivateKey);
    await expect(verifyIdToken(forged, keys, policy)).rejects.toThrow(TokenRejectedError);
    await expect(verifyIdToken(forged, keys, policy)).rejects.toMatchObject({
      reason: 'signature',
    });
  });

  it('refuses a tampered payload', async () => {
    const token = await mint();
    const [h, , s] = token.split('.');
    const swapped = Buffer.from(
      JSON.stringify({ iss: ISSUER, aud: CLIENT_ID, sub: 'someone-else', exp: 9e9 }),
    ).toString('base64url');
    await expect(verifyIdToken(`${h}.${swapped}.${s}`, keys, policy)).rejects.toMatchObject({
      reason: 'signature',
    });
  });

  it('refuses an unsigned token', async () => {
    const none = `${Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ iss: ISSUER, aud: CLIENT_ID, sub: SUB, exp: 9e9 }),
    ).toString('base64url')}.`;
    await expect(verifyIdToken(none, keys, policy)).rejects.toThrow(TokenRejectedError);
  });

  it('refuses a symmetric algorithm outright', async () => {
    // Verifying an HS* signature needs the key that mints it — either a shared
    // secret in Roster's environment, or a public key misused as an HMAC key.
    await expect(
      verifyIdToken(await mint(), keys, { ...policy, algorithms: ['HS256'] }),
    ).rejects.toThrow(/symmetric/i);
  });
});

describe('audience — what binds the token to Roster', () => {
  it('REFUSES a token minted for a different client at the same issuer', async () => {
    // Correctly signed by Google, genuinely issued, and about a real user —
    // just not to us. Without this check it verifies perfectly and identifies
    // someone we were never authorised for.
    const other = await mint({ aud: '9999.apps.googleusercontent.com' });
    await expect(verifyIdToken(other, keys, policy)).rejects.toMatchObject({
      reason: 'audience',
    });
  });

  it('refuses to verify at all when no client id is supplied', async () => {
    // A blank audience makes jose skip the check, accepting whoever it was
    // minted for. Refusing beats silently verifying something weaker.
    await expect(verifyIdToken(await mint(), keys, { ...policy, audience: '' })).rejects.toThrow(
      /audience/i,
    );
  });

  it('REFUSES a multi-audience token authorized for a different client', async () => {
    // The audience check is a MEMBERSHIP test, so listing Roster alongside the
    // real recipient satisfies it. `azp` names the client the token was
    // actually minted for, and it is the only thing separating this from ours.
    const shared = await mint({
      aud: [CLIENT_ID, '9999.apps.googleusercontent.com'],
      azp: '9999.apps.googleusercontent.com',
    });
    await expect(verifyIdToken(shared, keys, policy)).rejects.toMatchObject({
      reason: 'audience',
    });
  });

  it('REFUSES a multi-audience token with no azp to disambiguate it', async () => {
    const ambiguous = await mint({ aud: [CLIENT_ID, '9999.apps.googleusercontent.com'] });
    await expect(verifyIdToken(ambiguous, keys, policy)).rejects.toMatchObject({
      reason: 'audience',
    });
  });

  it('accepts a multi-audience token whose azp is us', async () => {
    const ours = await mint({
      aud: [CLIENT_ID, '9999.apps.googleusercontent.com'],
      azp: CLIENT_ID,
    });
    expect((await verifyIdToken(ours, keys, policy)).subject).toBe(SUB);
  });

  it('still accepts the single-audience token with no azp that Google mints', async () => {
    // The azp rules must not make the ordinary shape stricter — Google sends a
    // lone `aud` and frequently no `azp` at all.
    expect((await verifyIdToken(await mint(), keys, policy)).subject).toBe(SUB);
  });
});

describe('issuer', () => {
  it('refuses a token from another issuer entirely', async () => {
    const elsewhere = await mint({ iss: 'https://login.evil.example' });
    await expect(verifyIdToken(elsewhere, keys, policy)).rejects.toMatchObject({
      reason: 'issuer',
    });
  });

  it('does not extend Google’s scheme-less allowance to other issuers', async () => {
    // The alias is per-issuer on purpose; accepting a bare host everywhere
    // would weaken the check for providers that never do it.
    const bare = await mint({ iss: 'mcp.linear.app' });
    await expect(
      verifyIdToken(bare, keys, { ...policy, issuer: 'https://mcp.linear.app' }),
    ).rejects.toMatchObject({ reason: 'issuer' });
  });
});

describe('freshness', () => {
  it('refuses an expired token', async () => {
    const stale = await mint({ exp: Math.floor(Date.now() / 1000) - 3600 });
    await expect(verifyIdToken(stale, keys, policy)).rejects.toMatchObject({ reason: 'expired' });
  });

  it('refuses a token with no exp at all', async () => {
    // jose treats a missing exp as nothing to check, so this is our assertion.
    // An identity assertion that never expires stays replayable forever.
    const forever = await mint({ exp: undefined });
    await expect(verifyIdToken(forever, keys, policy)).rejects.toMatchObject({
      reason: 'expired',
    });
  });
});

describe('nonce', () => {
  it('accepts a matching nonce', async () => {
    const v = await verifyIdToken(await mint({ nonce: 'n-123' }), keys, {
      ...policy,
      nonce: 'n-123',
    });
    expect(v.subject).toBe(SUB);
  });

  it('refuses a token from a DIFFERENT authorization request', async () => {
    await expect(
      verifyIdToken(await mint({ nonce: 'n-old' }), keys, { ...policy, nonce: 'n-123' }),
    ).rejects.toMatchObject({ reason: 'malformed' });
  });

  it('refuses a token carrying no nonce when one was sent', async () => {
    await expect(
      verifyIdToken(await mint(), keys, { ...policy, nonce: 'n-123' }),
    ).rejects.toMatchObject({ reason: 'malformed' });
  });

  it('ignores the nonce when none was sent', async () => {
    const v = await verifyIdToken(await mint({ nonce: 'whatever' }), keys, policy);
    expect(v.subject).toBe(SUB);
  });
});

describe('subject', () => {
  it('refuses a token with no sub', async () => {
    await expect(verifyIdToken(await mint({ sub: undefined }), keys, policy)).rejects.toMatchObject(
      {
        reason: 'subject',
      },
    );
  });

  it('refuses a blank sub rather than keying an account on empty string', async () => {
    await expect(verifyIdToken(await mint({ sub: '   ' }), keys, policy)).rejects.toMatchObject({
      reason: 'subject',
    });
  });

  it('hands back the provider’s sub verbatim rather than a normalized one', async () => {
    // `sub` is opaque and becomes the account's primary key. Whitespace is only
    // ever inspected to decide whether a subject is there at all — rewriting the
    // value would mean two distinct provider accounts could land on one row.
    const v = await verifyIdToken(await mint({ sub: ' 42 ' }), keys, policy);
    expect(v.subject).toBe(' 42 ');
  });
});

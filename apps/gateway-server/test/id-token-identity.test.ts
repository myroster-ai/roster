/**
 * Connecting an account whose identity comes from an ID token, end to end.
 *
 * Needed because not every provider has a "who am I" tool. Google's Gmail MCP
 * exposes thirteen tools and not one reports the signed-in user, so `sub` from
 * the ID token is the only identity available — and it is also the only SAFE
 * one, since Google states an account's email can change while `sub` never does.
 *
 * These drive the real `ConnectFlow` against a fake provider that mints real
 * signed tokens, so the verification is genuinely exercised rather than stubbed.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { ConnectorRegistry, defineConnector, type UpstreamCaller } from '@roster/connector-sdk';
import { ConnectService } from '@roster/accounts';
import { LocalKeyWrapper } from '@roster/vault';
import { FixedClock } from '@roster/core-domain';
import { InMemoryAccountDirectory } from '@roster/testkit';
import { InMemoryOAuthClientStore } from '@roster/db';
import { PendingAuthorizationStore, type FetchLike } from '@roster/oauth';
import { ConnectFlow } from '../src/connect-flow';

const ORIGIN = 'https://mcp.oidc.test';
const BASE = 'http://127.0.0.1:8080';
const OWNER = '11111111-1111-4111-8111-111111111111';
const CLIENT_ID = 'static-oidc-client';
const SUB = '110169484474386276334';

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

let signingKey: SigningKey;
let foreignKey: SigningKey;
let jwks: { keys: JWK[] };

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  const jwk = (await exportJWK(pair.publicKey)) as JWK;
  jwk.kid = 'k1';
  jwk.alg = 'RS256';
  jwks = { keys: [jwk] };

  foreignKey = (await generateKeyPair('RS256')).privateKey;
});

/** A connector with no "who am I" tool — the Gmail shape. */
const oidcConnector = defineConnector({
  id: 'oidcish',
  displayName: 'OIDCish',
  upstream: { kind: 'http', url: `${ORIGIN}/mcp` },
  tokenLongevity: 'rotating',
  clientRegistration: 'static',
  secretPatterns: [{ name: 'oidcish', re: /\bya29\.[A-Za-z0-9._-]{10,}/g }],
  identity: {
    from: 'id_token',
    extract: (c) => ({
      // sub, never email — an address can change and would silently create a
      // duplicate account row the day it does.
      providerAccountId: c.subject,
      accountEmail: c.email,
      label: c.name ?? undefined,
    }),
  },
  tools: [
    { name: 'oidcish_list', description: 'list', inputSchema: { type: 'object' }, mutates: false },
  ],
});

interface MintOptions {
  sub?: string;
  aud?: string;
  email?: string;
  nonce?: string | null;
  signWith?: SigningKey;
}

/**
 * `dir` is a parameter so a second connect can run against the SAME stored
 * accounts — reconnecting is the only way to observe whether a row is keyed on
 * `sub` or on something that changed since.
 */
function harness(mintOpts: MintOptions = {}, dir = new InMemoryAccountDirectory()) {
  const wrapper = new LocalKeyWrapper(Buffer.alloc(32, 11).toString('base64'));
  const clock = new FixedClock(1_000_000);
  const registry = new ConnectorRegistry();
  registry.register(oidcConnector);

  let sentNonce: string | undefined;

  const fetchImpl: FetchLike = async (url, init) => {
    const u = new URL(url);
    const json = (b: unknown) =>
      new Response(JSON.stringify(b), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    if (u.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return json({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
    }
    if (u.pathname === '/.well-known/oauth-authorization-server') {
      return json({
        issuer: ORIGIN,
        authorization_endpoint: `${ORIGIN}/authorize`,
        token_endpoint: `${ORIGIN}/token`,
        jwks_uri: `${ORIGIN}/certs`,
      });
    }
    if (u.pathname === '/certs') return json(jwks);

    if (u.pathname === '/token') {
      // The provider echoes the nonce it was given, as a real OIDC server does.
      const echoed = mintOpts.nonce === null ? undefined : (mintOpts.nonce ?? sentNonce);
      const idToken = new SignJWT({
        sub: mintOpts.sub ?? SUB,
        email: mintOpts.email ?? 'someone@example.com',
        email_verified: true,
        name: 'Some One',
        ...(echoed ? { nonce: echoed } : {}),
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuedAt()
        .setExpirationTime('1h')
        .setIssuer(ORIGIN)
        .setAudience(mintOpts.aud ?? CLIENT_ID);

      return idToken.sign(mintOpts.signWith ?? signingKey).then((jwt) =>
        json({
          access_token: 'ya29.the-access-token',
          refresh_token: 'rt-1',
          expires_in: 3600,
          scope: 'openid email',
          id_token: jwt,
        }),
      );
    }
    return new Response('nope', { status: 404 });
  };

  const upstream: UpstreamCaller = {
    call: async () => {
      throw new Error('no upstream identity call should happen for an id_token connector');
    },
  };

  const flow = new ConnectFlow({
    registry,
    clients: new InMemoryOAuthClientStore(),
    pending: new PendingAuthorizationStore(clock),
    connect: new ConnectService({ directory: dir, wrapper }),
    upstream,
    clock,
    baseUrl: BASE,
    fetchImpl,
    staticClients: new Map([['oidcish', { clientId: CLIENT_ID, clientSecret: 'shh' }]]),
  });

  const connect = async () => {
    const started = await flow.start({ ownerId: OWNER, provider: 'oidcish', alias: 'work' });
    const url = new URL(started.authorizeUrl);
    sentNonce = url.searchParams.get('nonce') ?? undefined;
    return {
      url,
      complete: () =>
        flow.complete({
          code: 'the-code',
          state: started.state,
          browserNonce: started.browserNonce,
        }),
    };
  };

  return { flow, dir, connect, nonceSent: () => sentNonce };
}

describe('identifying an account from its ID token', () => {
  it('uses sub as the provider account id, never the email', async () => {
    const h = harness();
    const { complete } = await h.connect();
    const result = await complete();

    expect(result.providerAccountId).toBe(SUB);
    expect(result.accountEmail).toBe('someone@example.com');
  });

  it('makes no upstream call — there is no identity tool to call', async () => {
    // The upstream double throws if touched. A connector of this shape must
    // never reach it, which is the whole reason the variant exists.
    const h = harness();
    const { complete } = await h.connect();
    await expect(complete()).resolves.toBeTruthy();
  });

  it('sends a nonce on the authorize request', async () => {
    const h = harness();
    const { url } = await h.connect();
    expect(url.searchParams.get('nonce')).toBeTruthy();
  });

  it('keys the stored account on sub, so a changed email does not duplicate it', async () => {
    const h = harness();
    await (await h.connect()).complete();

    // Same account, new address — exactly what Google warns can happen. The
    // reconnect has to actually RUN against the same directory: keying on email
    // is only observable as a second row appearing on the second connect.
    const h2 = harness({ email: 'renamed@example.com' }, h.dir);
    const result = await (await h2.connect()).complete();

    expect(result.providerAccountId).toBe(SUB);
    expect(result.accountEmail).toBe('renamed@example.com');

    const rows = await h.dir.listByOwner(OWNER);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.providerAccountId).toBe(SUB);
  });
});

describe('a bad ID token stops the connect', () => {
  it('REFUSES one signed by a key the issuer does not publish', async () => {
    // Correctly shaped, claims a real-looking sub, and would silently attach
    // an attacker-chosen account id to this alias.
    const h = harness({ signWith: foreignKey, sub: 'attacker-chosen' });
    const { complete } = await h.connect();
    await expect(complete()).rejects.toThrow();

    const stored = await h.dir.findByAlias({ ownerId: OWNER, provider: 'oidcish', alias: 'work' });
    expect(stored).toBeUndefined();
  });

  it('refuses one minted for a different client at the same issuer', async () => {
    const h = harness({ aud: 'someone-elses-client' });
    const { complete } = await h.connect();
    await expect(complete()).rejects.toThrow();
  });

  it('refuses one carrying a nonce from a different authorization request', async () => {
    const h = harness({ nonce: 'a-nonce-we-never-sent' });
    const { complete } = await h.connect();
    await expect(complete()).rejects.toThrow();
  });

  it('refuses one carrying no nonce at all', async () => {
    const h = harness({ nonce: null });
    const { complete } = await h.connect();
    await expect(complete()).rejects.toThrow();
  });

  it('stores nothing when verification fails', async () => {
    const h = harness({ signWith: foreignKey });
    const { complete } = await h.connect();
    await expect(complete()).rejects.toThrow();
    expect(await h.dir.listByOwner(OWNER)).toHaveLength(0);
  });
});

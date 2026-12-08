/**
 * The inner OAuth flow, end to end against a fake provider.
 *
 * The fake mirrors what Linear's remote MCP actually returned during the spike:
 * protected-resource metadata pointing at itself, a registration endpoint
 * issuing a PUBLIC client, and PKCE-gated code exchange.
 */

import { describe, it, expect } from 'vitest';
import {
  authServerMetadataUrls,
  buildAuthorizeUrl,
  createPkce,
  createState,
  discoverProvider,
  exchangeCode,
  OAuthError,
  MAX_PENDING_PER_OWNER,
  PendingAuthorizationStore,
  refreshAccessToken,
  registerClient,
  assertFetchableUrl,
  type FetchLike,
} from '../src';

const ORIGIN = 'https://mcp.example.test';
const UPSTREAM = `${ORIGIN}/mcp`;
const REDIRECT = 'http://127.0.0.1:8080/connect/example/callback';

interface FakeOpts {
  omitProtectedResource?: boolean;
  omitRegistration?: boolean;
  metadataAtRootOnly?: boolean;
  tokenStatus?: number;
  tokenBody?: Record<string, unknown>;
  /**
   * Serve authorization-server metadata with no `token_endpoint`.
   *
   * Exists for the strictness regression below: the field became optional on
   * `AuthServerMetadata` so ID-token verification could read the same
   * document for `jwks_uri` alone. Nothing but a test stops that from also
   * relaxing the connect flow.
   */
  omitTokenEndpoint?: boolean;
}

/** Records every request so tests can assert on what was actually sent. */
function makeFake(opts: FakeOpts = {}) {
  const seen: Array<{ url: string; method: string; body?: string }> = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const fetchImpl: FetchLike = async (url, init) => {
    seen.push({ url, method: init?.method ?? 'GET', body: init?.body as string | undefined });
    const u = new URL(url);

    if (u.pathname === '/.well-known/oauth-protected-resource') {
      if (opts.omitProtectedResource) return new Response('not found', { status: 404 });
      return json({
        resource: UPSTREAM,
        authorization_servers: [ORIGIN],
        scopes_supported: ['read', 'write'],
      });
    }

    if (u.pathname === '/.well-known/oauth-authorization-server') {
      return json({
        issuer: ORIGIN,
        authorization_endpoint: `${ORIGIN}/authorize`,
        ...(opts.omitTokenEndpoint ? {} : { token_endpoint: `${ORIGIN}/token` }),
        ...(opts.omitRegistration ? {} : { registration_endpoint: `${ORIGIN}/register` }),
        scopes_supported: ['read', 'write', 'openid', 'email'],
      });
    }

    if (u.pathname === '/register') {
      return json({ client_id: 'client-abc', token_endpoint_auth_method: 'none' }, 201);
    }

    if (u.pathname === '/token') {
      if (opts.tokenStatus && opts.tokenStatus >= 400) {
        return json(opts.tokenBody ?? { error: 'invalid_grant' }, opts.tokenStatus);
      }
      return json(
        opts.tokenBody ?? {
          access_token: 'at-1',
          refresh_token: 'rt-1',
          expires_in: 3600,
          scope: 'read write',
        },
      );
    }

    return new Response('not found', { status: 404 });
  };

  return { fetchImpl, seen };
}

describe('discovery', () => {
  it('resolves endpoints from the upstream MCP URL alone', async () => {
    const { fetchImpl } = makeFake();
    const p = await discoverProvider(fetchImpl, UPSTREAM);
    expect(p.resource).toBe(UPSTREAM);
    expect(p.metadata.authorization_endpoint).toBe(`${ORIGIN}/authorize`);
    expect(p.metadata.token_endpoint).toBe(`${ORIGIN}/token`);
    // Resource scopes win over issuer scopes: they describe what THIS resource
    // accepts, which is narrower (no openid/email).
    expect(p.scopesSupported).toEqual(['read', 'write']);
  });

  it('falls back to the origin as issuer when protected-resource metadata is absent', async () => {
    const { fetchImpl } = makeFake({ omitProtectedResource: true });
    const p = await discoverProvider(fetchImpl, UPSTREAM);
    expect(p.metadata.token_endpoint).toBe(`${ORIGIN}/token`);
    expect(p.resource).toBe(UPSTREAM);
  });

  it('explains itself when the provider publishes no metadata', async () => {
    const fetchImpl: FetchLike = async () => new Response('nope', { status: 404 });
    await expect(discoverProvider(fetchImpl, UPSTREAM)).rejects.toThrow(/manually registered/i);
  });

  it('still refuses metadata missing an endpoint the CONNECT flow needs', async () => {
    // The strictness regression. `token_endpoint` is optional on
    // `AuthServerMetadata` so ID-token verification can read the same
    // document for `jwks_uri` alone — a shared type loosened for one caller is
    // exactly how the other silently stops checking. `discoverProvider` names
    // the fields IT requires, so a document without them is not a discovery.
    const { fetchImpl } = makeFake({ omitTokenEndpoint: true });
    await expect(discoverProvider(fetchImpl, UPSTREAM)).rejects.toThrow(/manually registered/i);
  });

  it('tries the RFC 8414 path-aware URL before the root one', () => {
    expect(authServerMetadataUrls('https://x.test/tenant1')).toEqual([
      'https://x.test/.well-known/oauth-authorization-server/tenant1',
      'https://x.test/.well-known/oauth-authorization-server',
      'https://x.test/tenant1/.well-known/openid-configuration',
    ]);
    expect(authServerMetadataUrls('https://x.test')).toEqual([
      'https://x.test/.well-known/oauth-authorization-server',
    ]);
  });
});

describe('registration', () => {
  it('registers a public client with no secret', async () => {
    const { fetchImpl, seen } = makeFake();
    const p = await discoverProvider(fetchImpl, UPSTREAM);
    const c = await registerClient(fetchImpl, p, { clientName: 'Roster', redirectUri: REDIRECT });

    expect(c.clientId).toBe('client-abc');
    expect(c.clientSecret).toBeUndefined();

    const reg = seen.find((s) => s.url.endsWith('/register'));
    const body = JSON.parse(reg?.body ?? '{}');
    expect(body.token_endpoint_auth_method).toBe('none');
    expect(body.redirect_uris).toEqual([REDIRECT]);
    expect(body.grant_types).toContain('refresh_token');
  });

  it('says plainly when a provider cannot self-register', async () => {
    const { fetchImpl } = makeFake({ omitRegistration: true });
    const p = await discoverProvider(fetchImpl, UPSTREAM);
    await expect(
      registerClient(fetchImpl, p, { clientName: 'Roster', redirectUri: REDIRECT }),
    ).rejects.toThrow(/registered by hand/i);
  });
});

describe('authorize URL', () => {
  it('carries PKCE S256, state and the RFC 8707 resource indicator', async () => {
    const { fetchImpl } = makeFake();
    const p = await discoverProvider(fetchImpl, UPSTREAM);
    const c = await registerClient(fetchImpl, p, { clientName: 'Roster', redirectUri: REDIRECT });
    const pkce = createPkce();
    const state = createState();

    const url = new URL(buildAuthorizeUrl({ provider: p, client: c, pkce, state }));
    const q = url.searchParams;
    expect(q.get('response_type')).toBe('code');
    expect(q.get('client_id')).toBe('client-abc');
    expect(q.get('redirect_uri')).toBe(REDIRECT);
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('code_challenge')).toBe(pkce.codeChallenge);
    expect(q.get('state')).toBe(state);
    expect(q.get('resource')).toBe(UPSTREAM);
    expect(q.get('scope')).toBe('read write');
    // The verifier must never leave the server.
    expect(url.toString()).not.toContain(pkce.codeVerifier);
  });
});

describe('pkce', () => {
  it('derives the challenge as base64url(sha256(verifier)) and varies per call', () => {
    const a = createPkce();
    const b = createPkce();
    expect(a.codeVerifier).not.toBe(b.codeVerifier);
    expect(a.codeChallenge).not.toBe(a.codeVerifier);
    expect(a.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe('token exchange', () => {
  it('sends the verifier and resource, and normalises the response', async () => {
    const { fetchImpl, seen } = makeFake();
    const p = await discoverProvider(fetchImpl, UPSTREAM);
    const c = await registerClient(fetchImpl, p, { clientName: 'Roster', redirectUri: REDIRECT });

    const now = 1_800_000_000_000;
    const tok = await exchangeCode(fetchImpl, {
      provider: p,
      client: c,
      code: 'the-code',
      codeVerifier: 'the-verifier',
      now,
    });

    expect(tok.accessToken).toBe('at-1');
    expect(tok.refreshToken).toBe('rt-1');
    expect(tok.accessExpiresAt).toBe(now + 3_600_000);
    expect(tok.scopes).toEqual(['read', 'write']);

    const body = new URLSearchParams(seen.find((s) => s.url.endsWith('/token'))?.body ?? '');
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code_verifier')).toBe('the-verifier');
    expect(body.get('resource')).toBe(UPSTREAM);
    expect(body.get('client_id')).toBe('client-abc');
    // Public client: nothing to send, and nothing invented.
    expect(body.get('client_secret')).toBeNull();
  });

  it('treats a missing expires_in as non-expiring rather than already-expired', async () => {
    const { fetchImpl } = makeFake({ tokenBody: { access_token: 'at-2' } });
    const p = await discoverProvider(fetchImpl, UPSTREAM);
    const c = await registerClient(fetchImpl, p, { clientName: 'Roster', redirectUri: REDIRECT });
    const tok = await exchangeCode(fetchImpl, {
      provider: p,
      client: c,
      code: 'c',
      codeVerifier: 'v',
      now: 1,
    });
    // Linear's tokens behave this way; treating absence as 0 would make every
    // account look permanently stale to the refresher.
    expect(tok.accessExpiresAt).toBeNull();
    expect(tok.refreshToken).toBeNull();
  });

  it('surfaces the provider error without inventing a token', async () => {
    const { fetchImpl } = makeFake({
      tokenStatus: 400,
      tokenBody: { error: 'invalid_grant', error_description: 'code already used' },
    });
    const p = await discoverProvider(fetchImpl, UPSTREAM);
    const c = await registerClient(fetchImpl, p, { clientName: 'Roster', redirectUri: REDIRECT });
    await expect(
      exchangeCode(fetchImpl, { provider: p, client: c, code: 'c', codeVerifier: 'v', now: 1 }),
    ).rejects.toThrow(/invalid_grant.*code already used/);
  });

  it('never follows a redirect while posting a secret', async () => {
    // A 307 or 308 would re-send the body, verifier and secret included.
    const { fetchImpl: inner } = makeFake();
    const posts: { url: string; redirect?: string }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      if (init?.method === 'POST') posts.push({ url: String(url), redirect: init.redirect });
      return inner(url, init);
    };
    const p = await discoverProvider(fetchImpl, UPSTREAM);
    const c = await registerClient(fetchImpl, p, { clientName: 'Roster', redirectUri: REDIRECT });
    await exchangeCode(fetchImpl, { provider: p, client: c, code: 'c', codeVerifier: 'v', now: 1 });
    await refreshAccessToken(fetchImpl, { provider: p, client: c, refreshToken: 'rt', now: 1 });
    expect(posts.length).toBe(3);
    for (const post of posts) expect(post.redirect, post.url).toBe('manual');
  });

  it('carries the provider error code apart from its description', async () => {
    const { fetchImpl } = makeFake({
      tokenStatus: 400,
      tokenBody: { error: 'invalid_grant', error_description: 'code already used' },
    });
    const p = await discoverProvider(fetchImpl, UPSTREAM);
    const c = await registerClient(fetchImpl, p, { clientName: 'Roster', redirectUri: REDIRECT });
    const err = await exchangeCode(fetchImpl, {
      provider: p,
      client: c,
      code: 'c',
      codeVerifier: 'v',
      now: 1,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OAuthError);
    expect((err as OAuthError).code).toBe('invalid_grant');
    expect((err as OAuthError).status).toBe(400);
  });

  it('rejects a 200 that carries no access_token, naming its fields and no values', async () => {
    // Slack nests a user token; the message reaches a web page, so no value may.
    const nested = 'xoxp-nested-user-token-value';
    const { fetchImpl } = makeFake({
      tokenBody: { token_type: 'bearer', authed_user: { access_token: nested } },
    });
    const p = await discoverProvider(fetchImpl, UPSTREAM);
    const c = await registerClient(fetchImpl, p, { clientName: 'Roster', redirectUri: REDIRECT });
    const err = await exchangeCode(fetchImpl, {
      provider: p,
      client: c,
      code: 'c',
      codeVerifier: 'v',
      now: 1,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OAuthError);
    expect((err as Error).message).toContain('token_type, authed_user');
    expect((err as Error).message).not.toContain(nested);
  });

  it('refreshes with the refresh grant', async () => {
    const { fetchImpl, seen } = makeFake();
    const p = await discoverProvider(fetchImpl, UPSTREAM);
    const c = await registerClient(fetchImpl, p, { clientName: 'Roster', redirectUri: REDIRECT });
    await refreshAccessToken(fetchImpl, { provider: p, client: c, refreshToken: 'rt-1', now: 1 });
    const body = new URLSearchParams(
      seen.filter((s) => s.url.endsWith('/token')).pop()?.body ?? '',
    );
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('rt-1');
  });
});

describe('pending authorization store', () => {
  const at = (t: number) => ({ now: () => t });
  const entry = (state: string, createdAt: number) => ({
    state,
    codeVerifier: 'v',
    ownerId: 'owner-1',
    provider: 'example',
    alias: 'business',
    redirectUri: REDIRECT,
    browserBinding: 'digest-of-the-browser-nonce',
    createdAt,
  });

  it('round-trips an entry', () => {
    const s = new PendingAuthorizationStore(at(1000));
    s.put(entry('st', 1000));
    expect(s.take('st')?.ownerId).toBe('owner-1');
  });

  it('is single-use, so a replayed callback finds nothing', () => {
    const s = new PendingAuthorizationStore(at(1000));
    s.put(entry('st', 1000));
    expect(s.take('st')).toBeDefined();
    expect(s.take('st')).toBeUndefined();
  });

  it('lets a callback look before it spends the state', () => {
    let t = 1000;
    const s = new PendingAuthorizationStore({ now: () => t }, 60_000);
    s.put(entry('st', 1000));
    expect(s.peek('st')?.ownerId).toBe('owner-1');
    expect(s.peek('st')).toBeDefined();
    expect(s.take('st')).toBeDefined();
    expect(s.peek('st')).toBeUndefined();
    s.put(entry('old', 1000));
    t = 1000 + 60_001;
    expect(s.peek('old')).toBeUndefined();
  });

  it('keeps at most a set number in flight per owner, dropping the oldest', () => {
    let t = 1000;
    const s = new PendingAuthorizationStore({ now: () => t });
    for (let i = 0; i < MAX_PENDING_PER_OWNER + 5; i++) {
      s.put({ ...entry(`st-${i}`, t), ownerId: 'owner-1' });
      t += 1;
    }
    s.put({ ...entry('other', t), ownerId: 'owner-2' });
    expect(s.size).toBe(MAX_PENDING_PER_OWNER + 1);
    expect(s.take('st-0')).toBeUndefined();
    expect(s.take(`st-${MAX_PENDING_PER_OWNER + 4}`)).toBeDefined();
    expect(s.take('other')).toBeDefined();
  });

  it('expires an abandoned authorization', () => {
    let t = 1000;
    const s = new PendingAuthorizationStore({ now: () => t }, 60_000);
    s.put(entry('st', 1000));
    t = 1000 + 60_001;
    expect(s.take('st')).toBeUndefined();
    expect(s.size).toBe(0);
  });

  it('does not leak entries for authorizations never completed', () => {
    let t = 0;
    const s = new PendingAuthorizationStore({ now: () => t }, 1000);
    for (let i = 0; i < 50; i++) {
      s.put(entry(`st-${i}`, t));
      t += 100;
    }
    // Only those inside the TTL window remain.
    expect(s.size).toBeLessThanOrEqual(11);
  });
});

describe('SSRF and transport hardening', () => {
  it('rejects non-https and private/loopback hosts', () => {
    // Cloud metadata, loopback and RFC 1918 are the addresses a compromised
    // provider would point discovery at.
    for (const bad of [
      'http://mcp.example.test',
      'https://169.254.169.254/meta',
      'https://127.0.0.1/x',
      'https://localhost/x',
      'https://10.0.0.5/x',
      'https://192.168.1.1/x',
      'https://172.16.0.1/x',
      'https://[::1]/x',
    ]) {
      expect(() => assertFetchableUrl(bad, 'test')).toThrow(/must be https|private or loopback/);
    }
    expect(() => assertFetchableUrl('https://mcp.example.test/x', 'test')).not.toThrow();
  });

  it('refuses the same addresses however they are written (ROSTER-7)', () => {
    for (const bad of [
      // IPv4 in other notations: the URL parser makes them 127.0.0.1.
      'https://0x7f.1/x',
      'https://2130706433/x',
      'https://127.1/x',
      // IPv4 inside IPv6.
      'https://[::ffff:169.254.169.254]/x',
      'https://[::ffff:a9fe:a9fe]/x',
      'https://[::ffff:7f00:1]/x',
      'https://[0:0:0:0:0:ffff:127.0.0.1]/x',
      'https://[::a9fe:a9fe]/x',
      'https://[64:ff9b::a9fe:a9fe]/x',
      'https://[::ffff:0:7f00:1]/x', // IPv4-translated
      'https://[2002:a9fe:a9fe::]/x', // 6to4
      'https://[2001:0:4136:e378::1]/x', // Teredo
      'https://[fec0::1]/x', // site-local
      // Unspecified, shared, multicast and reserved space.
      'https://[::]/x',
      'https://0.0.0.0/x',
      'https://100.64.0.1/x',
      'https://224.0.0.1/x',
      'https://255.255.255.255/x',
      'https://[ff02::1]/x',
      'https://[fd00::1]/x',
      'https://[fe80::1]/x',
      // localhost with a trailing dot, and names under it (RFC 6761).
      'https://LOCALHOST./x',
      'https://api.localhost/x',
    ]) {
      expect(() => assertFetchableUrl(bad, 'test'), bad).toThrow(/private or loopback/);
    }
    for (const ok of [
      'https://8.8.8.8/x',
      'https://[::ffff:8.8.8.8]/x',
      'https://[2606:4700::1111]/x',
      'https://100.128.0.1/x', // just outside 100.64.0.0/10
      'https://172.32.0.1/x', // just outside 172.16.0.0/12
      'https://notlocalhost.example/x',
    ]) {
      expect(() => assertFetchableUrl(ok, 'test'), ok).not.toThrow();
    }
  });

  it('refuses metadata whose issuer does not match the one requested', async () => {
    const fetchImpl: FetchLike = async (url) => {
      const u = new URL(url);
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
      if (u.pathname === '/.well-known/oauth-protected-resource') {
        return json({ resource: UPSTREAM, authorization_servers: [ORIGIN] });
      }
      if (u.pathname === '/.well-known/oauth-authorization-server') {
        // Claims to be somebody else — a redirect or misconfiguration would
        // otherwise be adopted silently.
        return json({
          issuer: 'https://evil.example.test',
          authorization_endpoint: `${ORIGIN}/authorize`,
          token_endpoint: `${ORIGIN}/token`,
        });
      }
      return new Response('nope', { status: 404 });
    };
    await expect(discoverProvider(fetchImpl, UPSTREAM)).rejects.toThrow(/Issuer mismatch/i);
  });

  it('refuses an issuer pointing at a private host', async () => {
    const fetchImpl: FetchLike = async (url) => {
      if (new URL(url).pathname === '/.well-known/oauth-protected-resource') {
        return new Response(
          JSON.stringify({ authorization_servers: ['https://169.254.169.254'] }),
          { status: 200 },
        );
      }
      return new Response('nope', { status: 404 });
    };
    await expect(discoverProvider(fetchImpl, UPSTREAM)).rejects.toThrow(/private or loopback/i);
  });

  it('does not follow a redirect to reach metadata', async () => {
    // Without redirect:'manual' the host checks are bypassable in one hop.
    const fetchImpl: FetchLike = async (url) =>
      new Response('', { status: 302, headers: { Location: 'https://evil.example.test/meta' } });
    await expect(discoverProvider(fetchImpl, UPSTREAM)).rejects.toThrow(/No OAuth/i);
  });

  it('sets a timeout on discovery requests', async () => {
    const seen: Array<RequestInit | undefined> = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      seen.push(init);
      return new Response('nope', { status: 404 });
    };
    await expect(discoverProvider(fetchImpl, UPSTREAM)).rejects.toThrow();
    // Node's fetch has no default timeout; a hanging provider would block forever.
    expect(seen.every((i) => i?.signal !== undefined)).toBe(true);
    expect(seen.every((i) => i?.redirect === 'manual')).toBe(true);
  });
});

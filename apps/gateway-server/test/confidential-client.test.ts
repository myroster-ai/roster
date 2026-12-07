/**
 * Statically-registered confidential OAuth clients.
 *
 * Roster was built around providers that register Roster for themselves and
 * hand back a PUBLIC client — Linear does, and so do Notion and Atlassian. Slack
 * and Google do neither: verified from their live discovery documents, both
 * publish no `registration_endpoint` and neither offers a
 * `token_endpoint_auth_method` of `none`. So the connect flow threw before it
 * ever reached a consent screen, and both connectors were unbuildable.
 *
 * The property that matters is narrow and unglamorous: the `client_secret` has
 * to arrive at the token endpoint, on EVERY exchange that needs it — the
 * authorization-code swap, the refresh, and the revocation. Miss one and the
 * failure is silent-ish and badly misleading: a provider answers
 * `invalid_client`, `classifyOAuthError` reads that as terminal, and a healthy
 * account is marked `needs_reauth`. That is exactly how live accounts once
 * died overnight, reached from a different direction.
 */

import { describe, expect, it } from 'vitest';
import { ConnectorRegistry, defineConnector, type UpstreamCaller } from '@roster/connector-sdk';
import { ConnectService } from '@roster/accounts';
import { LocalKeyWrapper } from '@roster/vault';
import { FixedClock } from '@roster/core-domain';
import { InMemoryAccountDirectory } from '@roster/testkit';
import { InMemoryOAuthClientStore } from '@roster/db';
import { PendingAuthorizationStore, type FetchLike } from '@roster/oauth';
import { ConnectFlow } from '../src/connect-flow';
import type { StaticOAuthClient } from '../src/static-clients';

const ORIGIN = 'https://mcp.confidential.test';
const BASE = 'http://127.0.0.1:8080';
const OWNER = '11111111-1111-4111-8111-111111111111';

const CLIENT_ID = 'static-client-id';
const CLIENT_SECRET = 'static-client-secret-value';

/** Shaped like Slack: no registration endpoint, secret-only auth methods. */
const confidential = defineConnector({
  id: 'slackish',
  displayName: 'Slackish',
  upstream: { kind: 'http', url: `${ORIGIN}/mcp` },
  tokenLongevity: 'rotating',
  clientRegistration: 'static',
  secretPatterns: [{ name: 'slackish', re: /\bxoxb-[A-Za-z0-9-]{10,}/g }],
  identity: {
    tool: 'get_user',
    args: {},
    extract: (r: unknown) => {
      const u = r as { id?: string; email?: string };
      if (!u?.id) throw new Error('no id');
      return { providerAccountId: u.id, accountEmail: u.email ?? null };
    },
  },
  tools: [
    { name: 'slackish_list', description: 'list', inputSchema: { type: 'object' }, mutates: false },
  ],
});

/** Same provider shape, but self-registering — the Linear/Notion case. */
const publicClient = defineConnector({
  ...confidential,
  id: 'linearish',
  displayName: 'Linearish',
  clientRegistration: 'dynamic',
});

interface Captured {
  path: string;
  params: URLSearchParams;
}

function makeFetch() {
  const captured: Captured[] = [];
  let registrations = 0;

  const fetchImpl: FetchLike = async (url, init) => {
    const u = new URL(url);
    const json = (b: unknown, s = 200) =>
      new Response(JSON.stringify(b), {
        status: s,
        headers: { 'Content-Type': 'application/json' },
      });

    if (u.pathname === '/.well-known/oauth-protected-resource') {
      return json({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
    }
    if (u.pathname === '/.well-known/oauth-authorization-server') {
      return json({
        issuer: ORIGIN,
        authorization_endpoint: `${ORIGIN}/authorize`,
        token_endpoint: `${ORIGIN}/token`,
        revocation_endpoint: `${ORIGIN}/revoke`,
        // Present so the DYNAMIC connector can still register. The confidential
        // one must not touch it regardless — its mode is declared, not sniffed.
        registration_endpoint: `${ORIGIN}/register`,
        token_endpoint_auth_methods_supported: ['client_secret_post'],
      });
    }
    if (u.pathname === '/register') {
      registrations += 1;
      return json({ client_id: `dynamic-client-${registrations}` }, 201);
    }
    if (u.pathname === '/token' || u.pathname === '/revoke') {
      captured.push({ path: u.pathname, params: new URLSearchParams(String(init?.body ?? '')) });
      return json({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, scope: 'read' });
    }
    return new Response('nope', { status: 404 });
  };

  return { fetchImpl, captured, registrations: () => registrations };
}

function harness(staticClients?: Map<string, StaticOAuthClient>) {
  const dir = new InMemoryAccountDirectory();
  const wrapper = new LocalKeyWrapper(Buffer.alloc(32, 9).toString('base64'));
  const clock = new FixedClock(1_000_000);
  const registry = new ConnectorRegistry();
  registry.register(confidential);
  registry.register(publicClient);

  const { fetchImpl, captured, registrations } = makeFetch();
  const upstream: UpstreamCaller = {
    call: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ id: 'u_1', email: 'a@example.test' }) }],
      isError: false,
    }),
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
    staticClients:
      staticClients ??
      new Map([['slackish', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }]]),
  });

  return { flow, captured, registrations, dir };
}

/** Drive a full connect and return the token-endpoint request that resulted. */
async function connect(h: ReturnType<typeof harness>, provider: string) {
  const started = await h.flow.start({ ownerId: OWNER, provider, alias: 'work' });
  const state = new URL(started.authorizeUrl).searchParams.get('state') as string;
  await h.flow.complete({ code: 'the-code', state, browserNonce: started.browserNonce });
  return { authorizeUrl: new URL(started.authorizeUrl) };
}

describe('a provider whose client is registered by hand', () => {
  it('never calls the registration endpoint', async () => {
    const h = harness();
    await connect(h, 'slackish');
    // Even though this fake provider ADVERTISES one. The mode is declared by
    // the connector, so a provider that happens to support registration cannot
    // pull Roster onto a client it did not configure.
    expect(h.registrations()).toBe(0);
  });

  it('authorizes as the configured client id', async () => {
    const h = harness();
    const { authorizeUrl } = await connect(h, 'slackish');
    expect(authorizeUrl.searchParams.get('client_id')).toBe(CLIENT_ID);
  });

  it('still uses PKCE — a secret is not a substitute for it', async () => {
    const h = harness();
    const { authorizeUrl } = await connect(h, 'slackish');
    expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorizeUrl.searchParams.get('code_challenge')).toBeTruthy();

    const exchange = h.captured.find((c) => c.path === '/token');
    expect(exchange?.params.get('code_verifier')).toBeTruthy();
  });

  it('sends the client_secret on the authorization-code exchange', async () => {
    const h = harness();
    await connect(h, 'slackish');

    const exchange = h.captured.find((c) => c.path === '/token');
    expect(exchange?.params.get('client_id')).toBe(CLIENT_ID);
    expect(exchange?.params.get('client_secret')).toBe(CLIENT_SECRET);
  });

  it('offers the secret for REFRESH', async () => {
    const h = harness();
    const target = await h.flow.refreshTargetFor('slackish');
    // Without this the provider answers invalid_client, the classifier reads
    // terminal, and a working account is marked needs_reauth.
    expect(target?.client.clientId).toBe(CLIENT_ID);
    expect(target?.client.clientSecret).toBe(CLIENT_SECRET);
  });

  it('offers the secret for REVOCATION', async () => {
    const h = harness();
    const target = await h.flow.revocationTargetFor('slackish');
    expect(target?.clientId).toBe(CLIENT_ID);
    expect(target?.clientSecret).toBe(CLIENT_SECRET);
  });

  it('refuses to connect when the credentials were never configured', async () => {
    const h = harness(new Map());
    // Startup validation should have caught this; if something reaches here
    // anyway it must refuse rather than attempt an unauthenticated exchange.
    await expect(
      h.flow.start({ ownerId: OWNER, provider: 'slackish', alias: 'work' }),
    ).rejects.toThrow(/statically-configured OAuth client/);
  });
});

describe('a self-registering provider is unaffected', () => {
  it('still registers dynamically', async () => {
    const h = harness();
    await connect(h, 'linearish');
    expect(h.registrations()).toBe(1);
  });

  it('sends NO client_secret, because it has none', async () => {
    const h = harness();
    await connect(h, 'linearish');

    const exchange = h.captured.find((c) => c.path === '/token');
    expect(exchange?.params.get('client_id')).toBe('dynamic-client-1');
    expect(exchange?.params.has('client_secret')).toBe(false);
  });

  it('carries no secret into refresh or revocation', async () => {
    const h = harness();
    await connect(h, 'linearish');

    const refresh = await h.flow.refreshTargetFor('linearish');
    expect(refresh?.client.clientSecret).toBeUndefined();

    const revoke = await h.flow.revocationTargetFor('linearish');
    expect(revoke?.clientSecret).toBeUndefined();
  });
});

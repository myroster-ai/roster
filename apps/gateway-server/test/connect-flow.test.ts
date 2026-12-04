/**
 * The connect flow end to end against a fake provider.
 *
 * The properties worth protecting here are not "does it work" — they are:
 *   - the owner comes from the caller, never from anything the browser returns
 *   - a state is single-use, so a replayed callback cannot mint a second account
 *   - registration happens ONCE, because a second one strands an orphan client
 *     on the provider that nothing can delete
 */

import { describe, it, expect } from 'vitest';
import { ConnectorRegistry, defineConnector, type UpstreamCaller } from '@roster/connector-sdk';
import { AccountService, ConnectService } from '@roster/accounts';
import { LocalKeyWrapper } from '@roster/vault';
import { FixedClock } from '@roster/core-domain';
import { InMemoryAccountDirectory } from '@roster/testkit';
import { InMemoryOAuthClientStore } from '@roster/db';
import { PendingAuthorizationStore, type FetchLike } from '@roster/oauth';
import { BrowserNotBoundError, ConnectFlow, unwrapToolContent } from '../src/connect-flow';

const ORIGIN = 'https://mcp.fake.test';
const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER_OWNER = '22222222-2222-4222-8222-222222222222';
const BASE = 'http://127.0.0.1:8080';

const connector = defineConnector({
  id: 'fake',
  displayName: 'Fake',
  upstream: { kind: 'http', url: `${ORIGIN}/mcp` },
  tokenLongevity: 'refresh',
  secretPatterns: [{ name: 'fake-test', re: /\bfake_[A-Za-z0-9]{8,}/g }],
  identity: {
    tool: 'get_user',
    args: { query: 'me' },
    extract: (r: unknown) => {
      const u = r as { id?: string; email?: string };
      if (!u?.id) throw new Error('no id');
      return { providerAccountId: u.id, accountEmail: u.email ?? null };
    },
  },
  tools: [{ name: 'fake_list', description: 'list', inputSchema: { type: 'object' } }],
});

function makeFetch(opts: { clientSecret?: string } = {}) {
  const registrations: string[] = [];
  let discoveries = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    const u = new URL(url);
    const json = (b: unknown, s = 200) =>
      new Response(JSON.stringify(b), {
        status: s,
        headers: { 'Content-Type': 'application/json' },
      });

    if (u.pathname === '/.well-known/oauth-protected-resource') {
      discoveries++;
      return json({
        resource: `${ORIGIN}/mcp`,
        authorization_servers: [ORIGIN],
        scopes_supported: ['read', 'write'],
      });
    }
    if (u.pathname === '/.well-known/oauth-authorization-server') {
      return json({
        issuer: ORIGIN,
        authorization_endpoint: `${ORIGIN}/authorize`,
        token_endpoint: `${ORIGIN}/token`,
        registration_endpoint: `${ORIGIN}/register`,
        // Advertised, and pointed at the SAME URL as the token endpoint —
        // exactly how mcp.linear.app publishes it. Absent here until now, which
        // is why nothing exercised the revocation client lookup.
        revocation_endpoint: `${ORIGIN}/token`,
      });
    }
    if (u.pathname === '/register') {
      registrations.push(String(init?.body ?? ''));
      return json(
        {
          client_id: `client-${registrations.length}`,
          ...(opts.clientSecret ? { client_secret: opts.clientSecret } : {}),
        },
        201,
      );
    }
    if (u.pathname === '/token') {
      return json({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, scope: 'read' });
    }
    return new Response('nope', { status: 404 });
  };
  return { fetchImpl, registrations, discoveries: () => discoveries };
}

/** Upstream double that answers the identity call with a fixed user. */
function makeUpstream(user: { id: string; email: string }) {
  const calls: string[] = [];
  const upstream: UpstreamCaller = {
    call: async (req) => {
      calls.push(req.tool);
      return { content: [{ type: 'text', text: JSON.stringify(user) }], isError: false };
    },
  };
  return { upstream, calls };
}

function harness(
  user = { id: 'user-1', email: 'a@example.test' },
  fetchOpts: { clientSecret?: string } = {},
  flowOpts: { ticketTtlMs?: number } = {},
) {
  const dir = new InMemoryAccountDirectory();
  const wrapper = new LocalKeyWrapper(Buffer.alloc(32, 7).toString('base64'));
  const clock = new FixedClock(1_000_000);
  const registry = new ConnectorRegistry();
  registry.register(connector);
  const clients = new InMemoryOAuthClientStore();
  const { fetchImpl, registrations, discoveries } = makeFetch(fetchOpts);
  const { upstream, calls } = makeUpstream(user);
  const accounts = new AccountService({ directory: dir, wrapper, clock });
  const pending = new PendingAuthorizationStore(clock);
  const flow = new ConnectFlow({
    registry,
    clients,
    pending,
    connect: new ConnectService({ directory: dir, wrapper }),
    upstream,
    clock,
    baseUrl: BASE,
    fetchImpl,
    ...flowOpts,
  });
  return { flow, accounts, dir, registrations, calls, clock, pending, discoveries, clients };
}

/**
 * Refresh and revocation must find the client even when it was registered under
 * a DIFFERENT callback URL.
 *
 * This is a real production failure, reproduced. Roster's
 * first three accounts were connected from a local gateway sharing the deployed
 * database, so the only stored registration pointed at `127.0.0.1:3333`. The
 * deployed server looked up its own public callback, found nothing, and every
 * refresh failed `invalid_client` — classified terminal, so healthy accounts
 * were marked `needs_reauth` within minutes of the deploy.
 *
 * Neither grant carries a redirect URI (RFC 6749 §6, RFC 7009), so matching on
 * one was asking a question the protocol never asks.
 */
describe('token operations when the client was registered elsewhere', () => {
  const FOREIGN = 'http://127.0.0.1:3333/connect/fake/callback';

  async function withForeignRegistration() {
    const h = harness();
    await h.clients.save({
      provider: 'fake',
      issuer: ORIGIN,
      clientId: 'client-registered-locally',
      encClientSecret: null,
      kmsKeyVersion: null,
      redirectUri: FOREIGN,
      scopes: ['read', 'write'],
    });
    return h;
  }

  it('refresh finds the foreign registration instead of reporting no client', async () => {
    const { flow } = await withForeignRegistration();
    const target = await flow.refreshTargetFor('fake');
    expect(target).not.toBeNull();
    expect(target?.client.clientId).toBe('client-registered-locally');
  });

  it('revocation finds it too — a missing client_id makes Linear report a false success', async () => {
    const { flow } = await withForeignRegistration();
    const target = await flow.revocationTargetFor('fake');
    expect(target?.clientId).toBe('client-registered-locally');
  });

  it('still prefers this server own registration when it has one', async () => {
    const { flow, clients } = await withForeignRegistration();
    await clients.save({
      provider: 'fake',
      issuer: ORIGIN,
      clientId: 'client-registered-here',
      encClientSecret: null,
      kmsKeyVersion: null,
      redirectUri: `${BASE}/connect/fake/callback`,
      scopes: ['read', 'write'],
    });
    const target = await flow.refreshTargetFor('fake');
    expect(target?.client.clientId).toBe('client-registered-here');
  });

  it('reports no client when the provider has none at all', async () => {
    const { flow } = harness();
    expect(await flow.refreshTargetFor('fake')).toBeNull();
  });
});

describe('ConnectFlow.start', () => {
  it('builds an authorize URL pointing at this gateway callback', async () => {
    const { flow } = harness();
    const r = await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    const u = new URL(r.authorizeUrl);
    expect(u.origin + u.pathname).toBe(`${ORIGIN}/authorize`);
    expect(u.searchParams.get('redirect_uri')).toBe(`${BASE}/connect/fake/callback`);
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('resource')).toBe(`${ORIGIN}/mcp`);
  });

  it('rejects an unknown provider and a malformed alias', async () => {
    const { flow } = harness();
    await expect(flow.start({ ownerId: OWNER, provider: 'nope', alias: 'x' })).rejects.toThrow();
    await expect(
      flow.start({ ownerId: OWNER, provider: 'fake', alias: 'has spaces' }),
    ).rejects.toThrow(/Invalid alias/);
    await expect(flow.start({ ownerId: OWNER, provider: 'fake', alias: '' })).rejects.toThrow(
      /Invalid alias/,
    );
  });

  it('registers with the provider exactly once across many starts', async () => {
    const { flow, registrations } = harness();
    await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'a' });
    await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'b' });
    await flow.start({ ownerId: OTHER_OWNER, provider: 'fake', alias: 'c' });
    // A second registration would strand an orphan client on the provider.
    expect(registrations).toHaveLength(1);
  });
});

describe('ConnectFlow.complete', () => {
  it('stores the account under the alias, with identity from the provider', async () => {
    const { flow, accounts, calls } = harness({ id: 'user-42', email: 'work@example.test' });
    const started = await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    const state = new URL(started.authorizeUrl).searchParams.get('state') as string;

    const done = await flow.complete({
      code: 'the-code',
      state,
      browserSecret: started.browserSecret,
    });
    expect(done.ownerId).toBe(OWNER);
    expect(done.alias).toBe('business');
    expect(done.providerAccountId).toBe('user-42');
    expect(done.accountEmail).toBe('work@example.test');
    expect(calls).toEqual(['get_user']);

    const listed = await accounts.listAccounts(OWNER);
    expect(listed.map((a) => a.alias)).toEqual(['business']);
    // The placeholder this replaces left accountEmail null.
    expect(listed[0]?.accountEmail).toBe('work@example.test');
  });

  it('binds the account to the owner who STARTED it, not to the callback', async () => {
    const { flow, accounts } = harness();
    const started = await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    const state = new URL(started.authorizeUrl).searchParams.get('state') as string;
    await flow.complete({ code: 'c', state, browserSecret: started.browserSecret });

    expect((await accounts.listAccounts(OWNER)).length).toBe(1);
    // Nothing the browser returns can redirect the account to another tenant.
    expect(await accounts.listAccounts(OTHER_OWNER)).toEqual([]);
  });

  it('resolves the stored alias to the real token', async () => {
    const { flow, accounts } = harness();
    const started = await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    const state = new URL(started.authorizeUrl).searchParams.get('state') as string;
    await flow.complete({ code: 'c', state, browserSecret: started.browserSecret });

    const resolved = await accounts.getAccessToken({
      ownerId: OWNER,
      provider: 'fake',
      alias: 'business',
    });
    expect(resolved.accessToken).toBe('at-1');
  });

  it('refuses a replayed callback', async () => {
    const { flow } = harness();
    const started = await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    const state = new URL(started.authorizeUrl).searchParams.get('state') as string;
    await flow.complete({ code: 'c', state, browserSecret: started.browserSecret });
    await expect(
      flow.complete({ code: 'c', state, browserSecret: started.browserSecret }),
    ).rejects.toThrow(/already-used|expired|Unknown/i);
  });

  it('keeps only a digest of the browser secret, never the secret', async () => {
    const { flow, pending } = harness();
    const started = await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    const entries = (pending as unknown as { entries: Map<string, { browserBinding: string }> })
      .entries;
    const binding = entries.get(started.state)?.browserBinding ?? '';
    expect(binding).toMatch(/^[0-9a-f]{64}$/);
    expect(binding).not.toContain(started.browserSecret);
    expect(started.authorizeUrl).not.toContain(started.browserSecret);
  });

  it('refuses a callback from a browser that did not start the flow, and says whose Roster', async () => {
    // A consent link sent to someone else: their approval must not quietly
    // store their account under the sender.
    const { flow, accounts } = harness();
    const started = await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    for (const browserSecret of [undefined, '', 'someone-elses-cookie']) {
      const err = await flow
        .complete({ code: 'c', state: started.state, browserSecret })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BrowserNotBoundError);
      expect((err as BrowserNotBoundError).view).toEqual({
        ownerId: OWNER,
        provider: 'fake',
        alias: 'business',
        providerName: expect.any(String),
      });
    }
    expect(await accounts.listAccounts(OWNER)).toEqual([]);
    // The state is still live, for the page that asks the person.
    await flow.complete({ code: 'c', state: started.state, browserSecret: started.browserSecret });
    expect((await accounts.listAccounts(OWNER)).map((a) => a.alias)).toEqual(['business']);
  });

  it('completes once the person confirms on the page, and only once', async () => {
    const { flow, accounts } = harness();
    const started = await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    await flow.complete({ code: 'c', state: started.state, confirmedByPerson: true });
    expect((await accounts.listAccounts(OWNER)).length).toBe(1);
    await expect(
      flow.complete({ code: 'c', state: started.state, confirmedByPerson: true }),
    ).rejects.toThrow(/already-used|expired|Unknown/i);
  });

  it('refuses an unknown state', async () => {
    const { flow } = harness();
    await expect(flow.complete({ code: 'c', state: 'invented' })).rejects.toThrow(/Unknown/i);
  });

  it('refuses an expired authorization', async () => {
    const { flow, clock } = harness();
    const started = await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    const state = new URL(started.authorizeUrl).searchParams.get('state') as string;
    clock.advance(11 * 60 * 1000);
    await expect(
      flow.complete({ code: 'c', state, browserSecret: started.browserSecret }),
    ).rejects.toThrow(/expired|Unknown/i);
  });

  it('rejects a second alias for the same provider account', async () => {
    const { flow } = harness();
    const first = await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    await flow.complete({ code: 'c', state: first.state, browserSecret: first.browserSecret });
    const second = await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'duplicate' });
    // Same upstream user => same providerAccountId => already connected.
    await expect(
      flow.complete({ code: 'c', state: second.state, browserSecret: second.browserSecret }),
    ).rejects.toThrow(/already connected/i);
  });
});

describe('unwrapToolContent', () => {
  it('unwraps a JSON text block, and passes anything else through', () => {
    expect(unwrapToolContent([{ type: 'text', text: '{"id":"x"}' }])).toEqual({ id: 'x' });
    expect(unwrapToolContent([{ type: 'text', text: 'plain' }])).toBe('plain');
    expect(unwrapToolContent({ id: 'y' })).toEqual({ id: 'y' });
  });
});

describe('startForBrowser', () => {
  it('returns a first-party URL that does not carry OAuth state', async () => {
    const { flow } = harness();
    const r = await flow.startForBrowser({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    expect(r.connectUrl.startsWith(`${BASE}/connect?t=`)).toBe(true);
    // The provider's authorize URL carries `state`, the capability binding the
    // callback to an owner. Handing that to a model would let whoever reads the
    // transcript approve with their own account under this owner.
    expect(r.connectUrl).not.toContain('state=');
    expect(r.connectUrl).not.toContain(ORIGIN);
    // Nor the alias — nothing about the flow is readable from the link itself.
    expect(r.connectUrl).not.toContain('business');
  });

  it('redeems the ticket for the authorize URL bound to the calling owner', async () => {
    const { flow, pending } = harness();
    const r = await flow.startForBrowser({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    const ticket = new URL(r.connectUrl).searchParams.get('t') as string;

    const authorizeUrl = flow.redeemTicket(ticket)?.authorizeUrl as string;
    expect(authorizeUrl).toContain(`${ORIGIN}/authorize`);

    // The state behind the ticket was minted for the AUTHENTICATED caller, and
    // that is what the eventual callback binds the account to.
    const state = new URL(authorizeUrl).searchParams.get('state') as string;
    const entries = (pending as unknown as { entries: Map<string, { ownerId: string }> }).entries;
    expect(entries.get(state)?.ownerId).toBe(OWNER);
  });

  it('previews the ticket for the confirm page without using it or showing state', async () => {
    const { flow } = harness();
    const r = await flow.startForBrowser({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    const ticket = new URL(r.connectUrl).searchParams.get('t') as string;

    const view = flow.previewTicket(ticket);
    expect(view).toEqual({
      ownerId: OWNER,
      provider: 'fake',
      providerName: 'Fake',
      alias: 'business',
    });
    expect(JSON.stringify(view)).not.toContain('state=');
    expect(flow.redeemTicket(ticket)).toBeTruthy();
    expect(flow.previewTicket(ticket)).toBeUndefined();
  });

  it('is single-use: a replayed ticket redeems nothing', async () => {
    const { flow } = harness();
    const r = await flow.startForBrowser({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    const ticket = new URL(r.connectUrl).searchParams.get('t') as string;
    expect(flow.redeemTicket(ticket)).toBeTruthy();
    // Someone who finds the link in a browser history or a shared transcript
    // after the fact gets nothing.
    expect(flow.redeemTicket(ticket)).toBeUndefined();
  });

  it('expires, bounding how long a leaked link is worth anything', async () => {
    const { flow, clock } = harness(
      { id: 'user-1', email: 'a@example.test' },
      {},
      { ticketTtlMs: 60_000 },
    );
    const r = await flow.startForBrowser({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    const ticket = new URL(r.connectUrl).searchParams.get('t') as string;
    clock.advance(60_001);
    expect(flow.redeemTicket(ticket)).toBeUndefined();
  });

  it('refuses an unknown ticket, and an empty one', () => {
    const { flow } = harness();
    expect(flow.redeemTicket('not-a-real-ticket')).toBeUndefined();
    expect(flow.redeemTicket('')).toBeUndefined();
  });

  it('still validates provider and alias up front', async () => {
    const { flow } = harness();
    await expect(
      flow.startForBrowser({ ownerId: OWNER, provider: 'nope', alias: 'a' }),
    ).rejects.toThrow();
    await expect(
      flow.startForBrowser({ ownerId: OWNER, provider: 'fake', alias: 'bad alias' }),
    ).rejects.toThrow(/Invalid alias/);
    await expect(
      flow.startForBrowser({ ownerId: OWNER, provider: 'fake', alias: 'a&b=c' }),
    ).rejects.toThrow(/Invalid alias/);
  });

  it('DOES leave a pending authorization for a link nobody opens', async () => {
    // Asserted because it is the cost of the ticket design, and it used to be
    // the other way round: connectUrlFor minted no state, so an ignored link
    // left nothing behind. State has to move earlier now — it is the only way
    // to know the owner, since the browser that follows the link cannot
    // authenticate. The entry is bounded by the pending store's own TTL.
    const { flow, pending, clock } = harness();
    await flow.startForBrowser({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    expect(pending.size).toBe(1);
    clock.advance(11 * 60 * 1000); // past DEFAULT_TTL_MS
    expect(pending.size).toBe(0);
  });
});

describe('hardening', () => {
  it('refuses the exchange if the redirect URI changed mid-flight', async () => {
    const { flow, pending, clock } = harness();
    const started = await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'business' });
    const state = new URL(started.authorizeUrl).searchParams.get('state') as string;

    // Simulate baseUrl having changed between the two halves: the pending entry
    // holds the old redirect, clientFor would recompute a new one.
    const entry = (pending as unknown as { entries: Map<string, { redirectUri: string }> }).entries;
    const p = entry.get(state);
    if (p) p.redirectUri = 'http://elsewhere.test/connect/fake/callback';

    await expect(
      flow.complete({ code: 'c', state, browserSecret: started.browserSecret }),
    ).rejects.toThrow(/Redirect URI changed/i);
    expect(clock.now()).toBeGreaterThan(0);
  });

  it('re-discovers after the cache TTL expires', async () => {
    const { flow, clock, discoveries } = harness();
    await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'a' });
    await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'b' });
    expect(discoveries()).toBe(1); // cached

    clock.advance(61 * 60 * 1000);
    await flow.start({ ownerId: OWNER, provider: 'fake', alias: 'c' });
    // A wrong or rotated entry must not be believed for the process lifetime.
    expect(discoveries()).toBe(2);
  });
});

describe('confidential clients', () => {
  it('refuses a provider that issues a client_secret rather than dropping it', async () => {
    // We request token_endpoint_auth_method "none". If a provider issues a
    // secret anyway, storing it would mean plaintext at rest and dropping it
    // would make every later exchange fail with an opaque provider error.
    const { flow } = harness(undefined, { clientSecret: 'sh-secret' });
    await expect(
      flow.start({ ownerId: OWNER, provider: 'fake', alias: 'business' }),
    ).rejects.toThrow(/confidential client/i);
  });
});

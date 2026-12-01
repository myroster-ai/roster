/**
 * Provider-side revocation on disconnect.
 *
 * The property under test is narrow and the whole point of the feature: after
 * disconnect, the credential must not work at the PROVIDER. Deleting Roster's
 * copy was never the hard part — it is what the old implementation did while
 * telling the user, in its own result, that the token was still live.
 *
 * So the cases that matter are the dishonest ones: a provider that returns 200
 * and keeps honouring the token, and a revocation call that fails outright.
 * Both must leave the user with an accurate account of what happened.
 */

import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ForwardRequest, ForwardResult, UpstreamCaller } from '@roster/connector-sdk';
import { ConnectorRegistry, isIdTokenIdentity } from '@roster/connector-sdk';
import { linearConnector } from '@roster/connector-linear';
import { RevokeService } from '../src/revoke-service';
import { createRosterServer } from '../src/server';
import { AUTO_APPROVE, makeHarness } from './harness';

const TOKENS = { accessToken: 'access-tok', refreshToken: 'refresh-tok' };

function registry(): ConnectorRegistry {
  const r = new ConnectorRegistry();
  r.register(linearConnector);
  return r;
}

/** Upstream whose identity call reports whether the token still works. */
class FakeUpstream implements UpstreamCaller {
  calls: ForwardRequest[] = [];
  constructor(private readonly behaviour: 'works' | 'rejects' | 'throws') {}
  async call(req: ForwardRequest): Promise<ForwardResult> {
    this.calls.push(req);
    if (this.behaviour === 'throws') throw new Error('401 Unauthorized');
    return { content: { id: 'u_1' }, isError: this.behaviour === 'rejects' };
  }
}

interface Captured {
  url: string;
  body: string;
}

function fakeFetch(status: number, captured: Captured[] = []): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    captured.push({ url: String(url), body: String(init?.body ?? '') });
    return new Response(null, { status });
  }) as unknown as typeof fetch;
}

/**
 * The discovered revocation target, as the connect flow supplies it.
 *
 * The endpoint is the real one for Linear: it is on `mcp.linear.app` (the
 * issuer that actually minted the token), NOT the `api.linear.app` URL in
 * Linear's public docs. The client id is invented; a real one comes from
 * Roster's dynamic registration and is different for every install.
 */
const DISCOVERED = { url: 'https://mcp.linear.app/token', clientId: 'invented-client-id' };
const resolver = async () => DISCOVERED;

/** RevokeService wired the way production wires it. */
function service(
  upstream: FakeUpstream,
  fetchImpl: typeof fetch,
  resolve: (() => Promise<typeof DISCOVERED | null>) | undefined = resolver,
): RevokeService {
  return new RevokeService(registry(), upstream, fetchImpl, resolve);
}

describe('RevokeService', () => {
  it('reports, rather than throws, for an account whose connector is gone', async () => {
    const captured: Captured[] = [];
    const upstream = new FakeUpstream('works');
    const svc = service(upstream, fakeFetch(200, captured));
    const report = await svc.revoke('slack', TOKENS);

    expect(report).toMatchObject({ supported: false, revoked: false, stillUsable: null });
    expect(report.detail).toContain('No "slack" connector is enabled');
    expect(captured).toHaveLength(0);
    expect(upstream.calls).toHaveLength(0);
  });

  it('revokes and confirms the token stopped working', async () => {
    const svc = service(new FakeUpstream('throws'), fakeFetch(200));
    const report = await svc.revoke('linear', TOKENS);

    expect(report.supported).toBe(true);
    expect(report.revoked).toBe(true);
    expect(report.stillUsable).toBe(false);
    expect(report.detail).toMatch(/confirmed no longer usable/i);
  });

  it('does NOT report success when the provider says 200 but the token still works', async () => {
    // The case a status code alone cannot catch, and the reason disconnect
    // verifies instead of trusting: claiming "revoked" here would tell the user
    // they are safe while the credential keeps working.
    const svc = service(new FakeUpstream('works'), fakeFetch(200));
    const report = await svc.revoke('linear', TOKENS);

    expect(report.revoked).toBe(false);
    expect(report.stillUsable).toBe(true);
    expect(report.detail).toMatch(/STILL WORKS/);
    // The status codes must survive into the message. This branch fired for
    // real against Linear and reported only the alarm, leaving nothing to
    // diagnose from — "provider accepted it and did nothing" and "we sent a bad
    // request" are different bugs and the status is what separates them.
    expect(report.detail).toMatch(/HTTP 200/);
  });

  describe('a JWT access token that outlives a revoked refresh token', () => {
    // Craft, seen live: the refresh token is revoked, but its one-hour JWT
    // access token keeps working until it expires.
    const jwt = (expSec: number) =>
      [
        Buffer.from('{"alg":"ES256"}').toString('base64url'),
        Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url'),
        'sig',
      ].join('.');
    const inMinutes = (m: number) => Math.floor(Date.now() / 1000) + m * 60;

    /** Refresh revocation answers `refresh`, access revocation answers `access`. */
    function byType(refresh: number, access: number): typeof fetch {
      return (async (_url: string | URL, init?: RequestInit) =>
        new Response(null, {
          status: String(init?.body).includes('token_type_hint=refresh_token') ? refresh : access,
        })) as unknown as typeof fetch;
    }

    it('says when it expires, instead of sending the user to revoke it by hand', async () => {
      const svc = service(new FakeUpstream('works'), byType(200, 400));
      const report = await svc.revoke('linear', {
        accessToken: jwt(inMinutes(30)),
        refreshToken: 'refresh-tok',
      });

      expect(report.revoked).toBe(false);
      expect(report.stillUsable).toBe(true);
      expect(report.detail).toMatch(
        /^Partly revoked \(refresh_token: HTTP 200, access_token: HTTP 400\)\. Linear accepted/,
      );
      expect(report.detail).toMatch(
        /still works until \d{4}-\d\d-\d\d \d\d:\d\d UTC \(in (29|30) minutes\)/,
      );
      expect(report.detail).not.toMatch(/WARNING/);
    });

    it('still warns when the provider accepted both revocations and the token works', async () => {
      // 200 for both and a live token is a provider ignoring revocation, which
      // is exactly what the warning is for.
      const svc = service(new FakeUpstream('works'), byType(200, 200));
      const report = await svc.revoke('linear', {
        accessToken: jwt(inMinutes(30)),
        refreshToken: 'refresh-tok',
      });
      expect(report.detail).toMatch(/STILL WORKS/);
    });

    it('still warns for a token that lives longer than a day, or has an absurd expiry', async () => {
      for (const exp of [inMinutes(60 * 24 * 30), 9e12]) {
        const svc = service(new FakeUpstream('works'), byType(200, 400));
        const report = await svc.revoke('linear', {
          accessToken: jwt(exp),
          refreshToken: 'refresh-tok',
        });
        expect(report.detail, String(exp)).toMatch(/STILL WORKS/);
      }
    });

    it('still warns when the refresh revocation was refused', async () => {
      const svc = service(new FakeUpstream('works'), byType(400, 400));
      const report = await svc.revoke('linear', {
        accessToken: jwt(inMinutes(30)),
        refreshToken: 'refresh-tok',
      });
      expect(report.detail).toMatch(/STILL WORKS/);
    });

    it('still warns when the expiry is unknown or already past', async () => {
      for (const accessToken of ['opaque-tok', jwt(inMinutes(-5)), 'a.not-base64-json.c']) {
        const svc = service(new FakeUpstream('works'), byType(200, 400));
        const report = await svc.revoke('linear', { accessToken, refreshToken: 'refresh-tok' });
        expect(report.detail, accessToken).toMatch(/STILL WORKS/);
      }
    });

    it('still warns when there was no refresh token to revoke', async () => {
      const svc = service(new FakeUpstream('works'), byType(200, 200));
      const report = await svc.revoke('linear', {
        accessToken: jwt(inMinutes(30)),
        refreshToken: null,
      });
      expect(report.detail).toMatch(/STILL WORKS/);
    });
  });

  it('treats an upstream tool-level error as the token being dead', async () => {
    const svc = service(new FakeUpstream('rejects'), fakeFetch(200));
    const report = await svc.revoke('linear', TOKENS);
    expect(report.revoked).toBe(true);
    expect(report.stillUsable).toBe(false);
  });

  it('reports failure, not success, when the provider rejects the revocation', async () => {
    const svc = service(new FakeUpstream('throws'), fakeFetch(400));
    const report = await svc.revoke('linear', TOKENS);

    expect(report.revoked).toBe(false);
    expect(report.detail).toMatch(/did not confirm revocation/i);
    // 400 often means "already revoked", but it also covers a malformed
    // request. Guessing the benign reading is how a live token gets forgotten.
    expect(report.detail).toMatch(/personal API key/i);
  });

  it('survives a network failure without throwing', async () => {
    const boom = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const svc = service(new FakeUpstream('throws'), boom);
    const report = await svc.revoke('linear', TOKENS);
    expect(report.revoked).toBe(false);
    expect(report.detail).toMatch(/did not confirm/i);
  });

  it('revokes the refresh token before the access token', async () => {
    const captured: Captured[] = [];
    const svc = service(new FakeUpstream('throws'), fakeFetch(200, captured));
    await svc.revoke('linear', TOKENS);

    // RFC 7009: revoking a refresh token should invalidate its access tokens.
    // The other order can leave the grant alive.
    expect(captured).toHaveLength(2);
    const [first, second] = captured;
    expect(first?.body).toContain('token_type_hint=refresh_token');
    expect(second?.body).toContain('token_type_hint=access_token');
  });

  it('sends the token in the body, never the URL', async () => {
    const captured: Captured[] = [];
    const svc = service(new FakeUpstream('throws'), fakeFetch(200, captured));
    await svc.revoke('linear', { accessToken: 'super-secret', refreshToken: null });

    const [call] = captured;
    expect(call?.url).toBe(DISCOVERED.url);
    expect(call?.url).not.toContain('super-secret');
    expect(call?.body).toContain('token=super-secret');
  });

  it('posts to the DISCOVERED endpoint, not a URL baked into the connector', async () => {
    // Established the hard way: the connector hardcoded Linear's documented
    // api.linear.app/oauth/revoke, but these tokens are issued by the
    // mcp.linear.app authorization server, which had never seen them. Every
    // revocation went to a server that could not act on it.
    const captured: Captured[] = [];
    const withStaticUrl = new ConnectorRegistry();
    withStaticUrl.register({
      ...linearConnector,
      revoke: { url: 'https://api.linear.app/oauth/revoke' },
    });
    const svc = new RevokeService(
      withStaticUrl,
      new FakeUpstream('throws'),
      fakeFetch(200, captured),
      resolver,
    );
    await svc.revoke('linear', { accessToken: 'tok', refreshToken: null });

    expect(captured[0]?.url).toBe('https://mcp.linear.app/token');
  });

  it('identifies the client, which is what makes the provider act', async () => {
    // Without client_id the provider returned 200 and left the token working:
    // a silent no-op wearing a success code.
    const captured: Captured[] = [];
    const svc = service(new FakeUpstream('throws'), fakeFetch(200, captured));
    await svc.revoke('linear', { accessToken: 'tok', refreshToken: null });

    expect(captured[0]?.body).toContain(`client_id=${DISCOVERED.clientId}`);
  });

  it('falls back to the connector URL when the provider publishes no endpoint', async () => {
    const captured: Captured[] = [];
    const withStaticUrl = new ConnectorRegistry();
    withStaticUrl.register({
      ...linearConnector,
      revoke: { url: 'https://fallback.example/revoke' },
    });
    const svc = new RevokeService(
      withStaticUrl,
      new FakeUpstream('throws'),
      fakeFetch(200, captured),
      async () => null,
    );
    await svc.revoke('linear', { accessToken: 'tok', refreshToken: null });

    expect(captured[0]?.url).toBe('https://fallback.example/revoke');
  });

  it('says so plainly when no endpoint can be found at all', async () => {
    const svc = new RevokeService(
      registry(),
      new FakeUpstream('throws'),
      fakeFetch(200),
      async () => null,
    );
    const report = await svc.revoke('linear', TOKENS);

    expect(report.supported).toBe(false);
    expect(report.revoked).toBe(false);
    expect(report.detail).toMatch(/no revocation endpoint/i);
  });

  it('does not call the provider when there is nothing stored to revoke', async () => {
    const captured: Captured[] = [];
    const svc = service(new FakeUpstream('throws'), fakeFetch(200, captured));
    const report = await svc.revoke('linear', { accessToken: null, refreshToken: null });

    expect(captured).toHaveLength(0);
    expect(report.revoked).toBe(false);
    expect(report.detail).toMatch(/no stored token/i);
  });

  it('verifies with the connector identity call, not a guess', async () => {
    const upstream = new FakeUpstream('throws');
    const svc = service(upstream, fakeFetch(200));
    await svc.revoke('linear', TOKENS);

    expect(upstream.calls).toHaveLength(1);
    const [verifyCall] = upstream.calls;
    // Linear identifies accounts by calling a tool; narrow before reading it.
    const identity = linearConnector.identity;
    expect(identity && !isIdTokenIdentity(identity) ? identity.tool : null).toBe(verifyCall?.tool);
    expect(verifyCall?.accessToken).toBe(TOKENS.accessToken);
  });
});

const OWNER = '00000000-0000-4000-8000-0000000000cc';

/** A connected account plus a client wired to the real disconnect handler. */
async function withConnectedAccount(
  revoker?: RevokeService,
  provider = 'linear',
): Promise<{
  client: Client;
  accounts: ReturnType<typeof makeHarness>['accounts'];
}> {
  const h = makeHarness();
  await h.connect.connect({
    ownerId: OWNER,
    provider,
    alias: 'business',
    token: {
      providerAccountId: 'u_1',
      accountEmail: 'someone@example.com',
      scopes: ['read', 'write'],
      accessToken: 'the-live-access-token',
      refreshToken: 'the-live-refresh-token',
      accessExpiresAt: null,
    },
  });
  const server = createRosterServer(
    // Disconnect is gated on human confirmation; without this every
    // case below would fail as "not confirmed" and prove nothing about
    // revocation. The gate itself is covered in management-write-gate.test.ts.
    { ownerId: OWNER, confirmWrite: AUTO_APPROVE },
    { accounts: h.accounts, revoker },
  );
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { client, accounts: h.accounts };
}

async function disconnect(client: Client, provider = 'linear'): Promise<Record<string, unknown>> {
  const res = await client.callTool({
    name: 'roster_disconnect_account',
    arguments: { provider, account: 'business' },
  });
  const text = ((res.content ?? []) as Array<{ text?: string }>)[0]?.text ?? '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

describe('roster_disconnect_account', () => {
  it('revokes the real stored tokens, then disconnects', async () => {
    const captured: Captured[] = [];
    const revoker = service(new FakeUpstream('throws'), fakeFetch(200, captured));
    const { client, accounts } = await withConnectedAccount(revoker);

    const out = await disconnect(client);

    expect(out.disconnected).toBe(true);
    expect(out.revoked).toBe(true);
    // The DECRYPTED tokens must reach the provider — revoking the ciphertext
    // would look identical from the outside and accomplish nothing.
    expect(captured.map((c) => c.body).join('\n')).toContain('the-live-access-token');
    expect(captured.map((c) => c.body).join('\n')).toContain('the-live-refresh-token');
    expect(await accounts.listAccounts(OWNER)).toHaveLength(0);
    await client.close();
  });

  it('still disconnects when revocation fails, and says what is outstanding', async () => {
    // A provider outage must not strand the credential as stored AND live.
    const revoker = service(new FakeUpstream('throws'), fakeFetch(503));
    const { client, accounts } = await withConnectedAccount(revoker);

    const out = await disconnect(client);

    expect(out.disconnected).toBe(true);
    expect(out.revoked).toBe(false);
    expect(String(out.note)).toMatch(/did not confirm revocation/i);
    expect(await accounts.listAccounts(OWNER)).toHaveLength(0);
    await client.close();
  });

  it('disconnects an account whose connector was removed, and says what is left to do', async () => {
    // Slack accounts connected before Slack was removed are still stored.
    const captured: Captured[] = [];
    const upstream = new FakeUpstream('works');
    const { client, accounts } = await withConnectedAccount(
      service(upstream, fakeFetch(200, captured)),
      'slack',
    );

    const out = await disconnect(client, 'slack');

    expect(out.disconnected).toBe(true);
    expect(out.revoked).toBe(false);
    expect(String(out.note)).toMatch(/remove Roster's access in slack directly/);
    expect(captured).toHaveLength(0);
    expect(upstream.calls).toHaveLength(0);
    expect(await accounts.listAccounts(OWNER)).toHaveLength(0);
    await client.close();
  });

  it('warns loudly when the token survives the revocation', async () => {
    const revoker = service(new FakeUpstream('works'), fakeFetch(200));
    const { client } = await withConnectedAccount(revoker);

    const out = await disconnect(client);

    expect(out.revoked).toBe(false);
    expect(String(out.note)).toMatch(/WARNING/);
    await client.close();
  });

  it('no longer claims the token is unrevoked when it is not wired', async () => {
    const { client } = await withConnectedAccount(undefined);
    const out = await disconnect(client);

    expect(out.disconnected).toBe(true);
    expect(out.revoked).toBe(false);
    expect(String(out.note)).toMatch(/not configured/i);
    await client.close();
  });
});

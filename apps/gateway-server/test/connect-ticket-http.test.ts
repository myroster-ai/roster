/**
 * The browser connect entry over real HTTP.
 *
 * This exists because of a defect that ONLY appears once real auth is on, and
 * that no unit test could have shown: `roster_connect_account` hands a human a
 * link, and the route behind that link resolved the owner from the
 * `Authorization` header. An MCP client sends one. A browser following a link
 * cannot. So the moment bearer auth was enabled, every connect link 401'd — the
 * gateway was secure and could not connect an account.
 *
 * The resolver here therefore REFUSES EVERY REQUEST, which is exactly what a
 * real bearer resolver does for a browser navigation. If `/connect` needs it
 * to identify the caller, these tests fail. It does know names, because the
 * confirm page shows whose Roster the account joins.
 *
 * The link is two steps: GET shows that page and leaves the ticket alone, and
 * its Continue button POSTs the ticket, which is what spends it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server as HttpServer } from 'node:http';
import { FixedClock } from '@roster/core-domain';
import { createApp } from '../src/http';
import { ConnectTicketStore } from '../src/connect-tickets';
import { UnauthenticatedError, type OwnerResolver } from '../src/auth';
import { BrowserNotBoundError, type ConnectFlow } from '../src/connect-flow';
import { connectCookieName } from '../src/connect-routes';

const AUTHORIZE = 'https://provider.test/authorize?response_type=code&state=SECRET_STATE';
const TTL = 60_000;

const clock = new FixedClock(1_000_000);
const tickets = new ConnectTicketStore(clock, TTL);

let http: HttpServer;
const completions: Array<Record<string, unknown>> = [];
let base: string;
/** Set to serve as if this Roster were behind https. */
let httpsOrigin: string | undefined;

/**
 * Only the ticket half of ConnectFlow is exercised here; the OAuth machinery
 * behind `start()` has its own tests. The ticket store is the REAL one, so the
 * single-use and expiry behaviour asserted below is not simulated.
 */
const flow = {
  previewTicket: (t: string) => {
    const view = tickets.peek(t);
    return view && { ...view, providerName: 'Linear' };
  },
  redeemTicket: (t: string) => tickets.redeem(t),
  /**
   * Stands in for the flow's check: the right browser nonce, or the person's
   * confirmation, completes; anything else is a browser that did not start it.
   * The check itself is tested in connect-flow.test.ts.
   */
  complete: async (args: {
    code: string;
    state: string;
    browserNonce?: string;
    confirmedByPerson?: boolean;
  }) => {
    completions.push(args);
    if (!args.confirmedByPerson && args.browserNonce !== 'nonce-for-the-browser') {
      throw new BrowserNotBoundError({
        ownerId: 'owner-alice',
        provider: 'linear',
        alias: 'work',
        providerName: 'Linear',
      });
    }
    return {
      ownerId: 'owner-alice',
      provider: 'linear',
      alias: 'work',
      accountEmail: 'v@example.test',
      providerAccountId: 'u1',
    };
  },
  get publicOrigin() {
    return httpsOrigin ?? base;
  },
  pendingTtlMs: 600_000,
} as unknown as ConnectFlow;

/** What the token resolver does when a browser arrives with no header. */
const refusesEverything: OwnerResolver = {
  kind: 'token',
  resolve: () => Promise.reject(new UnauthenticatedError('No API token presented')),
  nameFor: (ownerId) => (ownerId === 'owner-alice' ? 'alice' : undefined),
};

const mint = (ownerId = 'owner-alice', alias = 'work') =>
  tickets.mint({
    authorizeUrl: AUTHORIZE,
    ownerId,
    provider: 'linear',
    alias,
    state: 'state-from-start',
    browserNonce: 'nonce-for-the-browser',
  });

beforeAll(async () => {
  const { app } = createApp({ resolver: refusesEverything, deps: { connectFlow: flow } });
  http = await new Promise((done) => {
    const s = app.listen(0, '127.0.0.1', () => done(s));
  });
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((done) => http.close(() => done()));
});

const open = (path: string) => fetch(`${base}${path}`, { redirect: 'manual' });

/** What the confirm page's form sends. `origin: null` sends no Origin at all. */
const proceed = (ticket: string, origin: string | null = base) =>
  fetch(`${base}/connect`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(origin === null ? {} : { origin }),
    },
    body: new URLSearchParams({ t: ticket }).toString(),
  });

describe('GET /connect?t=', () => {
  it('shows whose Roster, which provider and which alias, to a browser with no credentials', async () => {
    const res = await open(`/connect?t=${encodeURIComponent(mint())}`);
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain('the Roster of <strong>alice</strong>');
    expect(page).toContain('<strong>Linear</strong>');
    expect(page).toContain('<code>work</code>');
    expect(page).toContain('method="post" action="/connect"');
    // The consent URL, and the state in it, stay on the server until Continue.
    expect(page).not.toContain('SECRET_STATE');
    expect(res.headers.get('location')).toBeNull();
  });

  it('leaves the ticket alone, so a link preview cannot spend it', async () => {
    const ticket = mint();
    await open(`/connect?t=${ticket}`);
    await open(`/connect?t=${ticket}`);
    expect((await proceed(ticket)).status).toBe(303);
  });

  it('says "this Roster" when the owner has no name, as in dev mode', async () => {
    const page = await (await open(`/connect?t=${mint('owner-dev')}`)).text();
    expect(page).toContain('to this Roster');
    expect(page).not.toContain('the Roster of');
  });

  it('cannot be framed, cached or leak its address, and its form may only go to us or https', async () => {
    const res = await open(`/connect?t=${mint()}`);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-ancestors 'none'");
    // Not just the provider's origin: its authorize endpoint may redirect to
    // another host, and browsers check every hop after the form.
    expect(csp).toContain("form-action 'self' https:;");
    expect(csp).not.toContain('script-src');
  });

  it('refuses an expired ticket', async () => {
    const ticket = mint();
    clock.advance(TTL + 1);
    expect((await open(`/connect?t=${ticket}`)).status).toBe(400);
  });

  it('refuses a missing, empty, or invented ticket identically', async () => {
    for (const path of ['/connect', '/connect?t=', '/connect?t=made-up']) {
      const res = await open(path);
      expect(res.status).toBe(400);
      // One message for every failure: the differences are only useful to
      // someone probing for valid tickets.
      expect(await res.text()).toContain('no longer valid');
    }
  });

  it('does not reflect the ticket back into the page', async () => {
    const res = await open('/connect?t=%3Cscript%3Ealert(1)%3C%2Fscript%3E');
    const body = await res.text();
    expect(body).not.toContain('<script>alert(1)</script>');
  });
});

describe('POST /connect (the Continue button)', () => {
  it('sends the browser to the consent page, without caching the redirect', async () => {
    const res = await proceed(mint());
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(AUTHORIZE);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('is single-use, so a link found later is worthless', async () => {
    const ticket = mint();
    expect((await proceed(ticket)).status).toBe(303);
    const replay = await proceed(ticket);
    expect(replay.status).toBe(400);
    // Never a redirect, and never the state, on the failure path.
    expect(replay.headers.get('location')).toBeNull();
    expect(await replay.text()).not.toContain('SECRET_STATE');
    expect((await open(`/connect?t=${ticket}`)).status).toBe(400);
  });

  it('refuses a post from another site, and leaves the ticket usable', async () => {
    // A hidden form elsewhere would otherwise skip the page that names the owner.
    const ticket = mint();
    for (const origin of ['https://evil.example', 'null']) {
      const res = await proceed(ticket, origin);
      expect(res.status, origin).toBe(403);
      expect(res.headers.get('location')).toBeNull();
    }
    expect((await proceed(ticket)).status).toBe(303);
  });

  it('accepts the Continue click of a real browser, which sends Origin: null from this page', async () => {
    // The page sends Referrer-Policy: no-referrer, so a browser posts its form
    // with `Origin: null` and `Sec-Fetch-Site: same-origin`. Seen live.
    const post = (site: string) =>
      fetch(`${base}/connect`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'null',
          'sec-fetch-site': site,
        },
        body: `t=${mint()}`,
      });
    expect((await post('same-origin')).status).toBe(303);
    // A sandboxed frame elsewhere also sends null, but says cross-site.
    expect((await post('cross-site')).status).toBe(403);
  });

  it('refuses a cross-site post that sends no Origin but says where it came from', async () => {
    const res = await fetch(`${base}/connect`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'sec-fetch-site': 'cross-site',
      },
      body: `t=${mint()}`,
    });
    expect(res.status).toBe(403);
  });

  it('accepts a client that is not a browser, which has no person to trick', async () => {
    expect((await proceed(mint(), null)).status).toBe(303);
  });

  it('refuses an expired or missing ticket', async () => {
    const ticket = mint();
    clock.advance(TTL + 1);
    expect((await proceed(ticket)).status).toBe(400);
    expect((await proceed('')).status).toBe(400);
  });
});

describe('GET /connect/:provider', () => {
  it('still requires authentication, so it is not a way around the ticket', async () => {
    // The authenticated entry point is kept for callers that CAN present a
    // token. What matters is that it did not get quietly exempted: the owner
    // must never be derivable from the URL.
    const res = await open('/connect/fake?alias=business');
    expect(res.status).toBe(401);
  });
});

describe('the callback, bound to the browser that started it', () => {
  const STATE = 'state-from-start';
  const cookieName = () => connectCookieName(STATE, false);
  const callback = (cookie?: string) =>
    fetch(`${base}/connect/linear/callback?code=the-code&state=${STATE}`, {
      redirect: 'manual',
      headers: cookie ? { cookie } : {},
    });

  it('gives the browser that presses Continue a cookie for this flow alone', async () => {
    const res = await proceed(mint());
    const set = res.headers.get('set-cookie') ?? '';
    expect(set).toContain(`${cookieName()}=nonce-for-the-browser`);
    expect(set).toMatch(/HttpOnly/);
    expect(set).toMatch(/SameSite=Lax/);
    expect(set).toMatch(/Max-Age=600/);
  });

  it('connects when the callback comes back to that browser, and clears the cookie', async () => {
    completions.length = 0;
    const res = await callback(`${cookieName()}=nonce-for-the-browser`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('is now connected');
    expect(completions[0]).toMatchObject({ browserNonce: 'nonce-for-the-browser' });
    expect(res.headers.get('set-cookie')).toContain(`${cookieName()}=; Path=/connect; Max-Age=0`);
  });

  it('asks first when another browser comes back with the code, naming whose Roster', async () => {
    // A consent link forwarded to someone else lands here: nothing is saved.
    completions.length = 0;
    const res = await callback();
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain('This browser did not start this connection');
    expect(body).toContain('the Roster of <strong>alice</strong>');
    expect(body).toContain('action="/connect/linear/callback"');
    expect(body).toContain(`name="state" value="${STATE}"`);
    expect(res.headers.get('content-security-policy')).toContain("form-action 'self'");
    expect(completions).toHaveLength(1);
    expect(completions[0]?.confirmedByPerson).toBeUndefined();
  });

  it('posts the confirmation to the provider of the connection, not the one in the address', async () => {
    const res = await fetch(
      `${base}/connect/..%2Fapprove%2Fx/callback?code=the-code&state=${STATE}`,
      { redirect: 'manual' },
    );
    const body = await res.text();
    expect(body).toContain('action="/connect/linear/callback"');
    expect(body.match(/action="[^"]*"/g)).toEqual(['action="/connect/linear/callback"']);
  });

  it('over https, uses a __Host- cookie that is Secure, for the whole site', async () => {
    httpsOrigin = 'https://roster.example.com';
    try {
      const name = connectCookieName(STATE, true);
      expect(name).toMatch(/^__Host-roster-connect-[0-9a-f]{16}$/);
      const set = (await proceed(mint(), httpsOrigin)).headers.get('set-cookie') ?? '';
      expect(set).toContain(`${name}=nonce-for-the-browser; Path=/; Max-Age=600`);
      expect(set).toMatch(/; Secure/);
      expect(set).not.toMatch(/Domain=/i);

      completions.length = 0;
      const res = await callback(`${name}=nonce-for-the-browser`);
      expect(await res.text()).toContain('is now connected');
      expect(completions[0]).toMatchObject({ browserNonce: 'nonce-for-the-browser' });
      const cleared = res.headers.get('set-cookie') ?? '';
      expect(cleared).toContain(`${name}=; Path=/; Max-Age=0`);
      expect(cleared).toMatch(/; Secure/);
    } finally {
      httpsOrigin = undefined;
    }
  });

  const confirm = (origin: string | null, site?: string) =>
    fetch(`${base}/connect/linear/callback`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(origin === null ? {} : { origin }),
        ...(site ? { 'sec-fetch-site': site } : {}),
      },
      body: new URLSearchParams({ code: 'the-code', state: STATE }).toString(),
    });

  it('connects once the person presses Connect on that page', async () => {
    completions.length = 0;
    // The page sends no referrer, so its form posts with Origin: null.
    const res = await confirm('null', 'same-origin');
    expect(res.status).toBe(200);
    expect(completions[0]).toMatchObject({
      code: 'the-code',
      state: STATE,
      confirmedByPerson: true,
    });
  });

  it('refuses a confirmation posted from another site', async () => {
    completions.length = 0;
    for (const [origin, site] of [
      ['https://evil.example', undefined],
      ['null', 'cross-site'],
    ] as const) {
      expect((await confirm(origin, site)).status).toBe(403);
    }
    expect(completions).toHaveLength(0);
  });

  it('refuses a confirmation without a code or state', async () => {
    const res = await fetch(`${base}/connect/linear/callback`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base },
      body: 'code=&state=',
    });
    expect(res.status).toBe(400);
  });
});

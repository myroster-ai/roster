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
 * The resolver here therefore REFUSES EVERYTHING, which is exactly what a real
 * bearer resolver does for a browser navigation. If `/connect?t=` needs the
 * resolver at all, these tests fail.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server as HttpServer } from 'node:http';
import { FixedClock } from '@roster/core-domain';
import { createApp } from '../src/http';
import { ConnectTicketStore } from '../src/connect-tickets';
import { UnauthenticatedError, type OwnerResolver } from '../src/auth';
import type { ConnectFlow } from '../src/connect-flow';

const AUTHORIZE = 'https://provider.test/authorize?response_type=code&state=SECRET_STATE';
const TTL = 60_000;

const clock = new FixedClock(1_000_000);
const tickets = new ConnectTicketStore(clock, TTL);

/**
 * Only the ticket half of ConnectFlow is exercised here; the OAuth machinery
 * behind `start()` has its own tests. The ticket store is the REAL one, so the
 * single-use and expiry behaviour asserted below is not simulated.
 */
const flow = {
  redeemTicket: (t: string) => tickets.redeem(t),
} as unknown as ConnectFlow;

/** What the token resolver does when a browser arrives with no header. */
const refusesEverything: OwnerResolver = {
  kind: 'token',
  resolve: () => Promise.reject(new UnauthenticatedError('No API token presented')),
};

let http: HttpServer;
let base: string;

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

describe('GET /connect?t=', () => {
  it('redirects a browser that carries no credentials at all', async () => {
    const ticket = tickets.mint(AUTHORIZE);
    const res = await open(`/connect?t=${encodeURIComponent(ticket)}`);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(AUTHORIZE);
  });

  it('does not let an intermediary cache the redirect that carries state', async () => {
    const ticket = tickets.mint(AUTHORIZE);
    const res = await open(`/connect?t=${encodeURIComponent(ticket)}`);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('is single-use, so a link found later is worthless', async () => {
    const ticket = tickets.mint(AUTHORIZE);
    expect((await open(`/connect?t=${ticket}`)).status).toBe(302);
    const replay = await open(`/connect?t=${ticket}`);
    expect(replay.status).toBe(400);
    // Never a redirect, and never the state, on the failure path.
    expect(replay.headers.get('location')).toBeNull();
    expect(await replay.text()).not.toContain('SECRET_STATE');
  });

  it('refuses an expired ticket', async () => {
    const ticket = tickets.mint(AUTHORIZE);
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

describe('GET /connect/:provider', () => {
  it('still requires authentication, so it is not a way around the ticket', async () => {
    // The authenticated entry point is kept for callers that CAN present a
    // token. What matters is that it did not get quietly exempted: the owner
    // must never be derivable from the URL.
    const res = await open('/connect/fake?alias=business');
    expect(res.status).toBe(401);
  });
});

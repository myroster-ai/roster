/**
 * The connect-ticket store.
 *
 * A ticket is a bearer credential for one redirect, so the properties that
 * matter are the ones that bound what a leaked link is worth: it works once, it
 * dies on a clock, and it cannot be guessed.
 */

import { describe, expect, it } from 'vitest';
import { FixedClock } from '@roster/core-domain';
import {
  ConnectTicketStore,
  MAX_TICKETS_PER_OWNER,
  TICKET_TTL_MS,
  type ConnectTarget,
} from '../src/connect-tickets';

const URL_A = 'https://provider.test/authorize?state=aaa';
const URL_B = 'https://provider.test/authorize?state=bbb';

const target = (authorizeUrl: string): ConnectTarget => ({
  authorizeUrl,
  state: new URL(authorizeUrl).searchParams.get('state') as string,
  browserNonce: 'browser-nonce',
  ownerId: 'owner-1',
  provider: 'linear',
  alias: 'work',
});

describe('ConnectTicketStore', () => {
  it('redeems a minted ticket exactly once', () => {
    const store = new ConnectTicketStore(new FixedClock(0));
    const t = store.mint(target(URL_A));
    expect(store.redeem(t)?.authorizeUrl).toBe(URL_A);
    expect(store.redeem(t)).toBeUndefined();
  });

  it('expires on the entry itself, not on a sweep', () => {
    const clock = new FixedClock(0);
    const store = new ConnectTicketStore(clock, 1000);
    const t = store.mint(target(URL_A));
    clock.advance(1001);
    // Nothing has swept — this must still refuse, or a stale ticket stays live
    // for as long as the process is quiet.
    expect(store.redeem(t)).toBeUndefined();
  });

  it('keeps a ticket usable right up to the deadline', () => {
    const clock = new FixedClock(0);
    const store = new ConnectTicketStore(clock, 1000);
    const t = store.mint(target(URL_A));
    clock.advance(1000);
    expect(store.redeem(t)?.authorizeUrl).toBe(URL_A);
  });

  it('keeps tickets independent', () => {
    const store = new ConnectTicketStore(new FixedClock(0));
    const a = store.mint(target(URL_A));
    const b = store.mint(target(URL_B));
    expect(a).not.toBe(b);
    expect(store.redeem(a)?.authorizeUrl).toBe(URL_A);
    // Redeeming one must not consume the other.
    expect(store.redeem(b)?.authorizeUrl).toBe(URL_B);
  });

  it('lets the confirm page read a ticket without using it, and never shows the URL', () => {
    const clock = new FixedClock(0);
    const store = new ConnectTicketStore(clock, 1000);
    const t = store.mint(target(URL_A));
    const view = store.peek(t);
    expect(view).toEqual({
      ownerId: 'owner-1',
      provider: 'linear',
      alias: 'work',
    });
    // A link preview may peek any number of times; the ticket still works.
    store.peek(t);
    expect(JSON.stringify(view)).not.toContain('state=');
    expect(store.redeem(t)?.authorizeUrl).toBe(URL_A);
    expect(store.peek(t)).toBeUndefined();
  });

  it('shows nothing for an expired ticket', () => {
    const clock = new FixedClock(0);
    const store = new ConnectTicketStore(clock, 1000);
    const t = store.mint(target(URL_A));
    clock.advance(1001);
    expect(store.peek(t)).toBeUndefined();
    expect(store.peek('nope')).toBeUndefined();
  });

  it('returns undefined rather than throwing for junk input', () => {
    const store = new ConnectTicketStore(new FixedClock(0));
    expect(store.redeem('')).toBeUndefined();
    expect(store.redeem('nope')).toBeUndefined();
    expect(store.redeem('__proto__')).toBeUndefined();
  });

  it('mints unguessable, URL-safe tickets', () => {
    const store = new ConnectTicketStore(new FixedClock(0));
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) seen.add(store.mint(target(URL_A)));
    expect(seen.size).toBe(500);
    for (const t of seen) {
      // base64url of 32 bytes: no padding, nothing needing escaping in a query.
      expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(encodeURIComponent(t)).toBe(t);
    }
  });

  it('reclaims expired tickets instead of growing without bound', () => {
    const clock = new FixedClock(0);
    const store = new ConnectTicketStore(clock, 1000);
    for (let i = 0; i < 200; i++) store.mint(target(URL_A));
    clock.advance(1001);
    expect(store.size).toBe(0);
  });

  it('defaults to a short lifetime', () => {
    expect(TICKET_TTL_MS).toBe(5 * 60 * 1000);
  });
});

describe('tickets per owner', () => {
  it('keeps at most a set number per owner, dropping the oldest, and leaves others alone', () => {
    const clock = new FixedClock(0);
    const store = new ConnectTicketStore(clock);
    const minted: string[] = [];
    for (let i = 0; i < MAX_TICKETS_PER_OWNER + 3; i++) {
      minted.push(store.mint(target(URL_A)));
      clock.advance(1);
    }
    const others = store.mint({ ...target(URL_B), ownerId: 'owner-2' });
    expect(store.size).toBe(MAX_TICKETS_PER_OWNER + 1);
    expect(store.peek(minted[0]!)).toBeUndefined();
    expect(store.peek(minted.at(-1)!)).toBeDefined();
    expect(store.peek(others)).toBeDefined();
  });
});

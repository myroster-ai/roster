/**
 * Call rate limiting (exfiltration shapes).
 *
 * The property is about VOLUME, not any single call: every request a bulk
 * exfiltration makes is individually legitimate and would pass the write gate
 * and the owner check. So the tests are about budgets — that they are separate
 * where separation matters, that refusal is not charged for, and that nothing
 * reaches the provider once refused.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RATE_LIMITS,
  RateLimitedError,
  RateLimiter,
  type RateLimitConfig,
} from '../src/rate-limit';
import { ConnectorRouter } from '../src/connector-router';
import { AUTO_APPROVE, callText, makeHarness } from './harness';
import type { ForwardRequest, ForwardResult, UpstreamCaller } from '@roster/connector-sdk';
import { createRosterServer } from '../src/server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const KEY = { ownerId: 'owner-a', provider: 'linear', alias: 'business' };
const OTHER_ALIAS = { ...KEY, alias: 'personal' };
const OTHER_OWNER = { ...KEY, ownerId: 'owner-b' };

const CONFIG: RateLimitConfig = {
  perOwner: { capacity: 10, refillPerMinute: 60 },
  perAccount: { capacity: 4, refillPerMinute: 60 },
  perAccountWrite: { capacity: 2, refillPerMinute: 60 },
  perOwnerAccountChange: { capacity: 5, refillPerMinute: 2 },
};

function limiter(now: () => number = () => 0): RateLimiter {
  return new RateLimiter(CONFIG, now);
}

describe('RateLimiter', () => {
  it('allows up to the burst, then refuses', () => {
    const rl = limiter();
    for (let i = 0; i < 4; i++) expect(rl.check(KEY, false).allowed).toBe(true);
    const denied = rl.check(KEY, false);
    expect(denied.allowed).toBe(false);
    expect(denied.scope).toBe('account');
  });

  it('holds writes to a tighter budget than reads', () => {
    const rl = limiter();
    expect(rl.check(KEY, true).allowed).toBe(true);
    expect(rl.check(KEY, true).allowed).toBe(true);
    const denied = rl.check(KEY, true);
    expect(denied.allowed).toBe(false);
    expect(denied.scope).toBe('account-write');
    // Reads are unaffected: the write bucket is exhausted, the read budget is
    // not, and conflating them would let a burst of writes block ordinary use.
    expect(rl.check(KEY, false).allowed).toBe(true);
  });

  it('does not charge other buckets for a call it refuses', () => {
    // A client already being throttled on one account must not be able to burn
    // down the owner-wide budget by continuing to hammer it.
    const rl = limiter();
    for (let i = 0; i < 4; i++) rl.check(KEY, false);
    for (let i = 0; i < 20; i++) expect(rl.check(KEY, false).allowed).toBe(false);

    // The owner bucket has capacity 10; only the 4 that succeeded were charged,
    // so a different alias still has room.
    for (let i = 0; i < 4; i++) expect(rl.check(OTHER_ALIAS, false).allowed).toBe(true);
  });

  it('keeps one alias from starving another', () => {
    const rl = limiter();
    for (let i = 0; i < 4; i++) rl.check(KEY, false);
    expect(rl.check(KEY, false).allowed).toBe(false);
    expect(rl.check(OTHER_ALIAS, false).allowed).toBe(true);
  });

  it('caps an owner across all their accounts', () => {
    const rl = limiter();
    // 4 + 4 exhausts two aliases; the owner bucket (10) then has 2 left.
    for (let i = 0; i < 4; i++) rl.check(KEY, false);
    for (let i = 0; i < 4; i++) rl.check(OTHER_ALIAS, false);
    const third = { ...KEY, alias: 'third' };
    expect(rl.check(third, false).allowed).toBe(true);
    expect(rl.check(third, false).allowed).toBe(true);
    const denied = rl.check(third, false);
    expect(denied.allowed).toBe(false);
    expect(denied.scope).toBe('owner');
  });

  it("does not let one owner consume another owner's budget", () => {
    const rl = limiter();
    for (let i = 0; i < 10; i++) rl.check(KEY, false);
    expect(rl.check(KEY, false).allowed).toBe(false);
    expect(rl.check(OTHER_OWNER, false).allowed).toBe(true);
  });

  it('refills over time', () => {
    let clock = 0;
    const rl = limiter(() => clock);
    for (let i = 0; i < 4; i++) rl.check(KEY, false);
    expect(rl.check(KEY, false).allowed).toBe(false);

    clock += 1_000; // 60/min → one token per second
    expect(rl.check(KEY, false).allowed).toBe(true);
    expect(rl.check(KEY, false).allowed).toBe(false);
  });

  it('reports how long to wait, and the wait actually works', () => {
    let clock = 0;
    const rl = limiter(() => clock);
    for (let i = 0; i < 4; i++) rl.check(KEY, false);
    const denied = rl.check(KEY, false);
    expect(denied.retryAfterMs).toBeGreaterThan(0);

    clock += denied.retryAfterMs ?? 0;
    expect(rl.check(KEY, false).allowed).toBe(true);
  });

  it('never refills past the burst capacity', () => {
    let clock = 0;
    const rl = limiter(() => clock);
    clock += 60 * 60 * 1000; // an hour idle
    for (let i = 0; i < 4; i++) expect(rl.check(KEY, false).allowed).toBe(true);
    expect(rl.check(KEY, false).allowed).toBe(false);
  });

  it('reclaims refilled buckets instead of growing forever', () => {
    // The key space is (owner, provider, alias) — unbounded. A limiter that
    // leaks a bucket per key is its own denial of service.
    //
    // The owner budget is deliberately generous here so all 50 aliases are
    // ALLOWED and actually allocate. With the shared CONFIG the owner runs out
    // after 10 and the rest are refused without allocating — true, and covered
    // by its own test, but it would leave this one asserting nothing about
    // reclamation.
    let clock = 0;
    const roomy: RateLimitConfig = {
      perOwner: { capacity: 1000, refillPerMinute: 1000 },
      perAccount: { capacity: 4, refillPerMinute: 60 },
      perAccountWrite: { capacity: 2, refillPerMinute: 60 },
      perOwnerAccountChange: { capacity: 5, refillPerMinute: 2 },
    };
    const rl = new RateLimiter(roomy, () => clock);
    for (let i = 0; i < 50; i++) rl.check({ ...KEY, alias: `a${i}` }, false);
    // Exact, not `> 50`: 50 account buckets plus one shared owner bucket. A
    // loose bound passes even when the structure changes underneath it.
    expect(rl.size).toBe(51);

    clock += 10 * 60_000;
    rl.check(KEY, false); // any call triggers the sweep
    // Everything refilled and was dropped; only the two the trigger call just
    // created remain (owner + this alias).
    expect(rl.size).toBe(2);
  });

  it('does NOT hand back unspent tokens when it reclaims', () => {
    // The bug this replaced: the sweep dropped any bucket idle for five
    // minutes regardless of how much it held, so an exhausted bucket came back
    // at full capacity. Only reproducible when a bucket cannot refill fully
    // within the idle window — capacity 1000 at 1/min needs 1000 minutes — so
    // the shipped defaults hid it, and tightening a limit would have exposed it.
    let clock = 0;
    const slow: RateLimitConfig = {
      perOwner: { capacity: 100_000, refillPerMinute: 100_000 },
      perAccount: { capacity: 1000, refillPerMinute: 1 },
      perAccountWrite: { capacity: 1000, refillPerMinute: 1 },
      perOwnerAccountChange: { capacity: 5, refillPerMinute: 2 },
    };
    const rl = new RateLimiter(slow, () => clock);

    let spent = 0;
    for (let i = 0; i < 1000; i++) if (rl.check(KEY, false).allowed) spent++;
    expect(spent).toBe(1000);
    expect(rl.check(KEY, false).allowed).toBe(false);

    clock += 6 * 60_000; // 6 minutes idle earns exactly 6 tokens
    let granted = 0;
    for (let i = 0; i < 100; i++) if (rl.check(KEY, false).allowed) granted++;
    expect(granted).toBe(6);
  });

  it('stops allocating buckets for calls it has already refused', () => {
    // A throttled owner rotating aliases used to insert a map entry per alias,
    // so the traffic being suppressed was itself the memory pressure.
    const tight: RateLimitConfig = {
      perOwner: { capacity: 5, refillPerMinute: 5 },
      perAccount: { capacity: 100, refillPerMinute: 100 },
      perAccountWrite: { capacity: 100, refillPerMinute: 100 },
      perOwnerAccountChange: { capacity: 5, refillPerMinute: 2 },
    };
    const rl = new RateLimiter(tight, () => 0); // frozen clock: no sweep
    for (let i = 0; i < 5; i++) rl.check({ ...KEY, alias: 'a' }, false);
    const afterExhaustion = rl.size;

    for (let i = 0; i < 2000; i++) {
      expect(rl.check({ ...KEY, alias: `x${i}` }, false).allowed).toBe(false);
    }
    expect(rl.size).toBe(afterExhaustion);
  });

  it('ships defaults that permit ordinary interactive use', () => {
    const rl = new RateLimiter(DEFAULT_RATE_LIMITS, () => 0);
    // 20 reads back-to-back is a normal exploratory sequence.
    for (let i = 0; i < 20; i++) expect(rl.check(KEY, false).allowed).toBe(true);
  });
});

describe('router under a rate limit', () => {
  class CountingUpstream implements UpstreamCaller {
    calls: ForwardRequest[] = [];
    async call(req: ForwardRequest): Promise<ForwardResult> {
      this.calls.push(req);
      return { content: { ok: true }, isError: false };
    }
  }

  const OWNER = 'owner-rl';

  async function setup(rl: RateLimiter): Promise<{ client: Client; upstream: CountingUpstream }> {
    const h = makeHarness();
    await h.connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'business',
      token: {
        providerAccountId: 'u1',
        accountEmail: 'a@b.c',
        scopes: [],
        accessToken: 'tok',
        accessExpiresAt: null,
      },
    });
    const upstream = new CountingUpstream();
    const router = new ConnectorRouter(h.registry, h.accounts, upstream, rl);
    const server = createRosterServer(
      { ownerId: OWNER, confirmWrite: AUTO_APPROVE },
      { router, accounts: h.accounts },
    );
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't', version: '0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    return { client, upstream };
  }

  it('refuses past the budget and never reaches the provider', async () => {
    const { client, upstream } = await setup(limiter());

    for (let i = 0; i < 4; i++) {
      const ok = await callText(client, 'linear_list_issues', { account: 'business' });
      expect(ok.isError).toBe(false);
    }
    const denied = await callText(client, 'linear_list_issues', { account: 'business' });

    expect(denied.isError).toBe(true);
    expect(denied.text).toMatch(/rate limiting/i);
    // The whole point: a refused call costs the provider nothing.
    expect(upstream.calls).toHaveLength(4);
    await client.close();
  });

  it('throttles a write before it can prompt the user', async () => {
    // Rate limiting AFTER the confirmation prompt would turn throttling into a
    // way to spam the human with dialogs they cannot act on — so the check has
    // to come first, and this asserts the ordering rather than assuming it.
    let prompts = 0;
    const h = makeHarness();
    await h.connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'business',
      token: {
        providerAccountId: 'u1',
        accountEmail: 'a@b.c',
        scopes: [],
        accessToken: 'tok',
        accessExpiresAt: null,
      },
    });
    const upstream = new CountingUpstream();
    const router = new ConnectorRouter(h.registry, h.accounts, upstream, limiter());
    const ctx = {
      ownerId: OWNER,
      confirmWrite: {
        confirm: async () => {
          prompts++;
          return { approved: true };
        },
      },
    };
    const write = (title: string) =>
      router.call('linear_create_issue', { account: 'business', team: 'T', title }, ctx);

    await write('a'); // write budget is 2
    await write('b');
    const promptsBefore = prompts;
    const third = await write('c');

    expect(promptsBefore).toBe(2);
    expect(third.isError).toBe(true);
    expect(prompts).toBe(promptsBefore); // refused without asking anyone
    expect(upstream.calls).toHaveLength(2);
  });
});

describe("Roster's own account tools", () => {
  it('share the owner budget, and the ones that ask are held tighter', () => {
    let t = 0;
    const limiter = new RateLimiter(
      {
        perOwner: { capacity: 100, refillPerMinute: 100 },
        perAccount: { capacity: 100, refillPerMinute: 100 },
        perAccountWrite: { capacity: 100, refillPerMinute: 100 },
        perOwnerAccountChange: { capacity: 3, refillPerMinute: 1 },
      },
      () => t,
    );
    for (let i = 0; i < 3; i++) expect(limiter.checkAccountTool('alice', true).allowed).toBe(true);
    const refused = limiter.checkAccountTool('alice', true);
    expect(refused).toMatchObject({ allowed: false, scope: 'account-change' });
    expect(new RateLimitedError(refused).message).toMatch(/Too many account changes/);
    // Listing accounts, which asks nothing, is not held by that budget.
    expect(limiter.checkAccountTool('alice', false).allowed).toBe(true);
    // Another person has their own.
    expect(limiter.checkAccountTool('bob', true).allowed).toBe(true);
    t += 60_000;
    expect(limiter.checkAccountTool('alice', true).allowed).toBe(true);
  });

  it('draw on the same owner budget as connector calls', () => {
    const limiter = new RateLimiter({
      perOwner: { capacity: 2, refillPerMinute: 1 },
      perAccount: { capacity: 100, refillPerMinute: 100 },
      perAccountWrite: { capacity: 100, refillPerMinute: 100 },
      perOwnerAccountChange: { capacity: 100, refillPerMinute: 100 },
    });
    expect(limiter.check({ ownerId: 'alice', provider: 'linear', alias: 'w' }, false).allowed).toBe(
      true,
    );
    expect(limiter.checkAccountTool('alice', false).allowed).toBe(true);
    expect(limiter.checkAccountTool('alice', false)).toMatchObject({
      allowed: false,
      scope: 'owner',
    });
  });
});

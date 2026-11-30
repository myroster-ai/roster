import { describe, it, expect } from 'vitest';
import { FixedClock, type ProviderClient } from '@roster/core-domain';
import { decryptToken as vaultDecrypt, tokenBinding } from '@roster/vault';
import {
  InMemoryAccountStore,
  RotatingRefreshProvider,
  StaticRefreshProvider,
  FailingProvider,
  AmbiguousProvider,
} from '@roster/testkit';
import { runRefreshCycle, refreshOne, type RefresherDeps } from '../src/index';
import { makeWrapper, seedAccount } from './helpers';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

function deps(
  overrides: Partial<RefresherDeps> &
    Pick<RefresherDeps, 'store' | 'providers' | 'wrapper' | 'clock'>,
): RefresherDeps {
  return {
    safetyMarginMs: 20 * MIN,
    leaseMs: 2 * MIN,
    batchLimit: 100,
    jitter: () => 0,
    ...overrides,
  };
}

describe('what a successful refresh persists', () => {
  /**
   * A regression test. `commitRefresh` carried no access token, so a
   * refresh moved `accessExpiresAt` forward while leaving the EXPIRED ciphertext
   * in place. Every existing test passed, because every one of them asserted on
   * the refresh token and none had a reader for the access token — the account
   * reported healthy and injected a dead credential on every call.
   */
  it('stores the new access token, not just the rotated refresh token', async () => {
    const clock = new FixedClock(0);
    const wrapper = makeWrapper();
    const store = new InMemoryAccountStore();
    store.seed(
      await seedAccount(wrapper, clock, {
        id: 'a',
        provider: 'p',
        refreshToken: 'rt-0',
        accessToken: 'stale-access-token',
        accessTtlMs: HOUR,
        safetyMarginMs: 20 * MIN,
      }),
    );
    const providers = new Map<string, ProviderClient>([
      ['p', new RotatingRefreshProvider('rt-0', HOUR, null, clock)],
    ]);

    clock.set(HOUR);
    await runRefreshCycle(deps({ store, providers, wrapper, clock }));

    const row = store.get('a')!;
    const access = await vaultDecrypt(
      wrapper,
      JSON.parse(row.encAccessToken as string),
      tokenBinding(row, 'access'),
    );
    expect(access).toBe(`at-${HOUR}`);
    expect(access).not.toBe('stale-access-token');
  });

  it('carries the existing refresh token forward when the provider does not rotate', async () => {
    const clock = new FixedClock(0);
    const wrapper = makeWrapper();
    const store = new InMemoryAccountStore();
    store.seed(
      await seedAccount(wrapper, clock, {
        id: 'a',
        provider: 'p',
        refreshToken: 'rt-forever',
        accessTtlMs: HOUR,
        safetyMarginMs: 20 * MIN,
      }),
    );
    const providers = new Map<string, ProviderClient>([
      ['p', new StaticRefreshProvider(HOUR, clock)],
    ]);

    clock.set(HOUR);
    await runRefreshCycle(deps({ store, providers, wrapper, clock }));

    const row = store.get('a')!;
    expect(
      await vaultDecrypt(wrapper, JSON.parse(row.encRefreshToken), tokenBinding(row, 'refresh')),
    ).toBe('rt-forever');
    expect(
      await vaultDecrypt(
        wrapper,
        JSON.parse(row.encAccessToken as string),
        tokenBinding(row, 'access'),
      ),
    ).toBe(`at-${HOUR}`);
  });
});

describe('claimOne (the on-demand lease)', () => {
  async function seededStore(clock: FixedClock, wrapper: ReturnType<typeof makeWrapper>) {
    const store = new InMemoryAccountStore();
    store.seed(
      await seedAccount(wrapper, clock, {
        id: 'a',
        provider: 'p',
        refreshToken: 'rt',
        accessTtlMs: HOUR,
        safetyMarginMs: 20 * MIN,
      }),
    );
    return store;
  }

  it('claims an account that is not yet due, since the caller knows better', async () => {
    const clock = new FixedClock(0);
    const wrapper = makeWrapper();
    const store = await seededStore(clock, wrapper);

    // Nothing is due at t=0, so the scheduler would pass this over.
    expect(await store.claimDue(clock.now(), 2 * MIN, 10)).toHaveLength(0);
    expect(await store.claimOne('a', clock.now(), 2 * MIN)).not.toBeNull();
  });

  it('refuses a second claim while the lease is live, and allows one after it expires', async () => {
    const clock = new FixedClock(0);
    const wrapper = makeWrapper();
    const store = await seededStore(clock, wrapper);

    expect(await store.claimOne('a', clock.now(), 2 * MIN)).not.toBeNull();
    expect(await store.claimOne('a', clock.now(), 2 * MIN)).toBeNull();

    // A crashed holder must not lock the row out forever — the lease expires.
    clock.set(3 * MIN);
    expect(await store.claimOne('a', clock.now(), 2 * MIN)).not.toBeNull();
  });

  it('refuses an account that needs reauth', async () => {
    const clock = new FixedClock(0);
    const wrapper = makeWrapper();
    const store = await seededStore(clock, wrapper);
    // Claim first: markStatus only finalises a row the caller holds.
    await store.claimOne('a', clock.now(), 2 * MIN);
    await store.markStatus('a', 'needs_reauth');
    expect(await store.claimOne('a', clock.now(), 2 * MIN)).toBeNull();
  });

  it('ignores a markStatus from a worker whose lease was taken over', async () => {
    const clock = new FixedClock(0);
    const wrapper = makeWrapper();
    const store = await seededStore(clock, wrapper);

    // Worker A claims, then stalls past its own lease.
    await store.claimOne('a', clock.now(), 2 * MIN);
    clock.set(3 * MIN);

    // Worker B takes over and succeeds.
    const claimed = await store.claimOne('a', clock.now(), 2 * MIN);
    expect(claimed).not.toBeNull();
    await store.commitRefresh('a', {
      encAccessToken: '{"ct":"new-access"}',
      encRefreshToken: '{"ct":"new-refresh"}',
      kmsKeyVersion: wrapper.keyVersion,
      tokenVersion: (claimed as NonNullable<typeof claimed>).tokenVersion + 1,
      accessExpiresAt: clock.now() + HOUR,
      refreshExpiresAt: null,
      nextRefreshDueAt: clock.now() + 40 * MIN,
      status: 'active',
    });

    // A finally fails and reports it. The account is healthy and must stay so —
    // otherwise the user is told to reconnect something that works.
    await store.markStatus('a', 'needs_reauth', 'terminal');
    expect(store.get('a')!.status).toBe('active');
  });
});

describe('refresher status machine', () => {
  it('terminal error → needs_reauth', async () => {
    const clock = new FixedClock(0);
    const wrapper = makeWrapper();
    const store = new InMemoryAccountStore();
    store.seed(
      await seedAccount(wrapper, clock, {
        id: 'a',
        provider: 'p',
        refreshToken: 'rt',
        accessTtlMs: HOUR,
        safetyMarginMs: 20 * MIN,
      }),
    );
    const providers = new Map<string, ProviderClient>([
      ['p', new FailingProvider('invalid_grant')],
    ]);
    clock.set(HOUR); // make it due
    const s = await runRefreshCycle(deps({ store, providers, wrapper, clock }));
    expect(s.needsReauth).toBe(1);
    expect(store.get('a')!.status).toBe('needs_reauth');
  });

  it('transient error → stays active (never mass-flag on a blip)', async () => {
    const clock = new FixedClock(0);
    const wrapper = makeWrapper();
    const store = new InMemoryAccountStore();
    store.seed(
      await seedAccount(wrapper, clock, {
        id: 'a',
        provider: 'p',
        refreshToken: 'rt',
        accessTtlMs: HOUR,
        safetyMarginMs: 20 * MIN,
      }),
    );
    const providers = new Map<string, ProviderClient>([
      ['p', new FailingProvider('503 temporarily unavailable')],
    ]);
    clock.set(HOUR);
    await runRefreshCycle(deps({ store, providers, wrapper, clock }));
    expect(store.get('a')!.status).toBe('active');
  });

  it('ambiguous timeout → verify_needed (not needs_reauth)', async () => {
    const clock = new FixedClock(0);
    const wrapper = makeWrapper();
    const store = new InMemoryAccountStore();
    store.seed(
      await seedAccount(wrapper, clock, {
        id: 'a',
        provider: 'p',
        refreshToken: 'rt',
        accessTtlMs: HOUR,
        safetyMarginMs: 20 * MIN,
      }),
    );
    const providers = new Map<string, ProviderClient>([['p', new AmbiguousProvider()]]);
    clock.set(HOUR);
    await runRefreshCycle(deps({ store, providers, wrapper, clock }));
    expect(store.get('a')!.status).toBe('verify_needed');
  });

  it('rotating success persists the NEW refresh token and bumps token_version', async () => {
    const clock = new FixedClock(0);
    const wrapper = makeWrapper();
    const store = new InMemoryAccountStore();
    const rec = await seedAccount(wrapper, clock, {
      id: 'a',
      provider: 'rot',
      refreshToken: 'rt-initial',
      accessTtlMs: HOUR,
      safetyMarginMs: 20 * MIN,
      refreshWindowMs: 90 * 24 * HOUR,
    });
    store.seed(rec);
    const provider = new RotatingRefreshProvider('rt-initial', HOUR, 90 * 24 * HOUR, clock);
    const providers = new Map<string, ProviderClient>([['rot', provider]]);
    clock.set(HOUR);

    const claimed = await store.claimDue(clock.now(), 2 * MIN, 10);
    await refreshOne(claimed[0]!, deps({ store, providers, wrapper, clock }));

    const after = store.get('a')!;
    expect(after.tokenVersion).toBe(2);
    expect(after.status).toBe('active');
    const stored = await vaultDecrypt(
      wrapper,
      JSON.parse(after.encRefreshToken),
      tokenBinding(after, 'refresh'),
    );
    expect(stored).not.toBe('rt-initial'); // rotated
    expect(stored).toBe(provider.currentToken); // and it matches what the provider expects next
  });
});

describe('single-flight lease', () => {
  it('a second claim gets nothing while the first lease is held', async () => {
    const wrapper = makeWrapper();
    const seedClock = new FixedClock(0);
    const store = new InMemoryAccountStore();
    store.seed(
      await seedAccount(wrapper, seedClock, {
        id: 'a',
        provider: 'p',
        refreshToken: 'rt',
        accessTtlMs: HOUR,
        safetyMarginMs: 20 * MIN,
      }),
    );
    const now = HOUR; // due: nextRefreshDueAt = 0 + HOUR - 20min < HOUR
    const first = await store.claimDue(now, 2 * MIN, 10);
    const second = await store.claimDue(now, 2 * MIN, 10);
    expect(first.length).toBe(1);
    expect(second.length).toBe(0);
  });
});

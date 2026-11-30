import { describe, it, expect } from 'vitest';
import { FixedClock, type ProviderClient } from '@roster/core-domain';
import { decryptToken, tokenBinding } from '@roster/vault';
import {
  InMemoryAccountStore,
  StaticRefreshProvider,
  RotatingRefreshProvider,
  SlidingRefreshProvider,
} from '@roster/testkit';
import { runRefreshCycle } from '../src/index';
import { makeWrapper, seedAccount } from './helpers';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/**
 * The promise: connect several accounts, walk away for a month, come back and
 * NONE of them needs re-authentication. Proven in milliseconds with a fake
 * clock across every token profile (static, rotating, sliding-window).
 */
describe('no re-auth for a month', () => {
  it('keeps every account alive over 35 simulated days, zero re-auth', async () => {
    const clock = new FixedClock(0);
    const wrapper = makeWrapper();
    const store = new InMemoryAccountStore();
    const accessTtl = HOUR;
    const margin = 20 * MIN;
    const window = 90 * DAY;

    const rotating = new RotatingRefreshProvider('rot-init', accessTtl, window, clock);
    const sliding = new SlidingRefreshProvider('slide-init', accessTtl, window, clock);
    const providers = new Map<string, ProviderClient>([
      ['static', new StaticRefreshProvider(accessTtl, clock)],
      ['rotating', rotating],
      ['sliding', sliding],
    ]);

    store.seed(
      await seedAccount(wrapper, clock, {
        id: 'slack_business',
        provider: 'static',
        refreshToken: 'static-tok',
        accessTtlMs: accessTtl,
        safetyMarginMs: margin,
      }),
    );
    store.seed(
      await seedAccount(wrapper, clock, {
        id: 'gmail_acme',
        provider: 'rotating',
        refreshToken: 'rot-init',
        accessTtlMs: accessTtl,
        safetyMarginMs: margin,
        refreshWindowMs: window,
      }),
    );
    store.seed(
      await seedAccount(wrapper, clock, {
        id: 'outlook_personal',
        provider: 'sliding',
        refreshToken: 'slide-init',
        accessTtlMs: accessTtl,
        safetyMarginMs: margin,
        refreshWindowMs: window,
      }),
    );

    const totals = { refreshed: 0, needsReauth: 0, verifyNeeded: 0 };
    const step = 30 * MIN;
    while (clock.now() <= 35 * DAY) {
      const s = await runRefreshCycle({
        store,
        providers,
        wrapper,
        clock,
        safetyMarginMs: margin,
        leaseMs: 2 * MIN,
        batchLimit: 100,
        jitter: () => 0,
      });
      totals.refreshed += s.refreshed;
      totals.needsReauth += s.needsReauth;
      totals.verifyNeeded += s.verifyNeeded;
      clock.advance(step);
    }

    // Nobody was ever forced to reconnect.
    expect(totals.needsReauth).toBe(0);
    expect(totals.verifyNeeded).toBe(0);
    for (const r of store.all()) {
      expect(r.status).toBe('active');
    }

    // The refresher actually did continuous work (many refreshes over 35 days).
    expect(totals.refreshed).toBeGreaterThan(500);

    // The rotating account rotated its refresh token many times, and the CURRENT
    // stored token is exactly the one the provider now expects — proving the
    // "refresh → persist new token" chain never broke (no self-brick).
    const gmail = store.get('gmail_acme')!;
    expect(gmail.tokenVersion).toBeGreaterThan(500);
    const storedRotating = await decryptToken(
      wrapper,
      JSON.parse(gmail.encRefreshToken),
      tokenBinding(gmail, 'refresh'),
    );
    expect(storedRotating).not.toBe('rot-init');
    expect(storedRotating).toBe(rotating.currentToken);

    // A real call using the stored token still succeeds after a month.
    await expect(rotating.refresh(storedRotating)).resolves.toBeDefined();
  });
});

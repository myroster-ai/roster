import { describe, it, expect } from 'vitest';
import {
  classifyOAuthError,
  shouldRefresh,
  nextRefreshDueAt,
  FixedClock,
  aliasKeyString,
} from '../src/index';

describe('classifyOAuthError', () => {
  it('flags known terminal signals as terminal', () => {
    expect(classifyOAuthError('invalid_grant')).toBe('terminal');
    expect(classifyOAuthError('Token has been revoked')).toBe('terminal');
    expect(classifyOAuthError('access_denied')).toBe('terminal');
  });

  it('defaults everything else to transient (never mass-flag on a blip)', () => {
    expect(classifyOAuthError(500)).toBe('transient');
    expect(classifyOAuthError(429)).toBe('transient');
    expect(classifyOAuthError('temporarily unavailable')).toBe('transient');
    expect(classifyOAuthError('ETIMEDOUT')).toBe('transient');
  });
});

describe('shouldRefresh', () => {
  it('refreshes once inside the safety margin', () => {
    const expiresAt = 1_000_000;
    expect(shouldRefresh({ expiresAt, now: 100_000, safetyMarginMs: 60_000 })).toBe(false);
    expect(shouldRefresh({ expiresAt, now: 940_001, safetyMarginMs: 60_000 })).toBe(true);
  });
});

describe('nextRefreshDueAt', () => {
  it('subtracts the margin and adds jitter', () => {
    expect(nextRefreshDueAt(1_000_000, 60_000, 500)).toBe(940_500);
  });
});

describe('FixedClock', () => {
  it('advances deterministically (the basis for the month-in-ms test)', () => {
    const clock = new FixedClock(0);
    clock.advance(35 * 24 * 60 * 60 * 1000);
    expect(clock.now()).toBe(3_024_000_000);
  });
});

describe('aliasKeyString', () => {
  it('always includes ownerId to prevent cross-tenant key collisions', () => {
    expect(aliasKeyString({ ownerId: 'u1', provider: 'google', alias: 'acme' })).toBe(
      'u1::google::acme',
    );
  });
});

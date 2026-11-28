/**
 * Injectable clock. Everything time-dependent takes a Clock so the "warm for a
 * month" behavior is testable in milliseconds via FixedClock.
 */

export interface Clock {
  now(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
};

/** Test clock. Advance it to simulate the passage of time deterministically. */
export class FixedClock implements Clock {
  private t: number;
  constructor(startMs = 0) {
    this.t = startMs;
  }
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
  set(ms: number): void {
    this.t = ms;
  }
}

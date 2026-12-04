/**
 * Short-lived store for in-flight authorizations, keyed by `state`.
 *
 * The owner and alias live HERE, server-side, rather than being encoded into
 * the `state` parameter: whatever is in `state` comes back from the browser
 * under the user's control, so binding a token to an owner carried in it would
 * let a caller choose whose account gets written.
 *
 * Entries expire — an abandoned consent screen must not leave a usable
 * authorization sitting around indefinitely, and `state` is single-use so a
 * replayed callback finds nothing.
 *
 * In-memory for now, which means it does not survive a restart and does not
 * span replicas. Both are fine for a single process;
 * running more than one replica needs a shared store (Redis or a table) first.
 */

import type { PendingAuthorization } from './types';

export const DEFAULT_TTL_MS = 10 * 60 * 1000;

/**
 * Most authorizations one owner may have in flight. A person connects one
 * account at a time; a model calling the connect tool in a loop would
 * otherwise grow this map for as long as the loop ran. Past the cap the
 * owner's oldest is dropped, so the newest link always works.
 */
export const MAX_PENDING_PER_OWNER = 20;

/** Operations between memory sweeps. See `maybeSweep`. */
const SWEEP_EVERY = 100;

export interface Clock {
  now(): number;
}

export class PendingAuthorizationStore {
  private readonly entries = new Map<string, PendingAuthorization>();
  private opsSinceSweep = 0;

  constructor(
    private readonly clock: Clock,
    readonly ttlMs: number = DEFAULT_TTL_MS,
  ) {}

  put(pending: PendingAuthorization): void {
    this.maybeSweep();
    this.makeRoomFor(pending.ownerId);
    this.entries.set(pending.state, pending);
  }

  /**
   * The live authorization for a state, left in place. For a callback that
   * must first ask the person, before the state is spent.
   */
  peek(state: string): PendingAuthorization | undefined {
    this.maybeSweep();
    const hit = this.entries.get(state);
    if (!hit || this.clock.now() - hit.createdAt > this.ttlMs) return undefined;
    return hit;
  }

  /**
   * Drop the owner's oldest authorizations until one more fits under the cap.
   *
   * A scan of the whole map, unlike the sweep (see `maybeSweep`), but the cap
   * is what bounds the map: at most MAX_PENDING_PER_OWNER for each person who
   * can use this Roster, so no one client can make it long.
   */
  private makeRoomFor(ownerId: string): void {
    const own = [...this.entries.values()].filter((p) => p.ownerId === ownerId);
    if (own.length < MAX_PENDING_PER_OWNER) return;
    own.sort((a, b) => a.createdAt - b.createdAt);
    for (const old of own.slice(0, own.length - MAX_PENDING_PER_OWNER + 1)) {
      this.entries.delete(old.state);
    }
  }

  /**
   * Single-use: a state is consumed on read, so a replayed callback fails.
   * Expiry is checked on the entry itself, so a stale one never resolves even
   * when the periodic sweep has not reached it yet.
   */
  take(state: string): PendingAuthorization | undefined {
    this.maybeSweep();
    const hit = this.entries.get(state);
    if (!hit) return undefined;
    this.entries.delete(state);
    if (this.clock.now() - hit.createdAt > this.ttlMs) return undefined;
    return hit;
  }

  get size(): number {
    this.sweep();
    return this.entries.size;
  }

  /**
   * Sweeping on EVERY operation made each connect O(N) over all pending
   * authorizations, so one client opening many unfinished flows degraded the
   * whole gateway. Correctness never depended on it — `take` checks the entry's
   * own age — so it runs periodically purely to bound memory.
   */
  private maybeSweep(): void {
    if (++this.opsSinceSweep < SWEEP_EVERY) return;
    this.sweep();
  }

  private sweep(): void {
    this.opsSinceSweep = 0;
    const cutoff = this.clock.now() - this.ttlMs;
    for (const [state, p] of this.entries) {
      if (p.createdAt < cutoff) this.entries.delete(state);
    }
  }
}

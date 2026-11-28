/**
 * Session registry: owner pinning and lifetime.
 *
 * The registry is what makes a session id safe to hand out. It is a routing
 * key, not a credential, so the only property that really matters here is that
 * presenting someone else's session id gets you nothing.
 */

import { describe, expect, it, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  McpSessionRegistry,
  OwnerMismatchError,
  UnknownSessionError,
  sessionIdOf,
} from '../src/mcp-sessions';

const OWNER = 'owner-a';
const OTHER = 'owner-b';

function makeServer(): Server {
  return new Server({ name: 'test', version: '0.0.0' }, { capabilities: { tools: {} } });
}

interface Internals {
  sessions: Map<string, { transport: unknown; server: unknown; ownerId: string; lastSeen: number }>;
  now: () => number;
  evictOverCap: (ownerId: string) => void;
}

const internals = (reg: McpSessionRegistry): Internals => reg as unknown as Internals;

/**
 * Register a session without a real handshake.
 *
 * The SDK only mints a session id while handling `initialize`, which needs a
 * live transport — so these tests drive the registry directly and leave the
 * end-to-end path to http-session.test.ts, which uses a real client.
 *
 * `close` can be made to reject: an uncooperative transport is the whole point
 * of the unhandled-rejection test, and a fake that always resolves cannot show
 * that bug.
 */
function seed(
  reg: McpSessionRegistry,
  ownerId: string,
  id: string,
  opts: { lastSeen?: number; rejectOnClose?: boolean } = {},
): void {
  const close = opts.rejectOnClose
    ? async () => {
        throw new Error(`close failed for ${id}`);
      }
    : async () => undefined;
  internals(reg).sessions.set(id, {
    transport: { close, sessionId: id },
    server: { close },
    ownerId,
    lastSeen: opts.lastSeen ?? internals(reg).now(),
  });
}

/** Run `fn`, then report any unhandled rejection it produced. */
async function unhandledRejectionsDuring(fn: () => void): Promise<unknown[]> {
  const seen: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    seen.push(reason);
  };
  // Vitest installs its own handler; capture ours first so the rejection is
  // observed here rather than failing the run.
  const previous = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', onUnhandled);
  try {
    fn();
    // Unhandled rejections are reported after the microtask queue drains.
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    for (const l of previous) process.on('unhandledRejection', l as never);
  }
  return seen;
}

describe('McpSessionRegistry', () => {
  it('returns the transport to the owner that opened the session', () => {
    const reg = new McpSessionRegistry();
    seed(reg, OWNER, 's1');
    expect(reg.resolve('s1', OWNER)).toBeTruthy();
  });

  it('refuses a different owner holding a valid session id', () => {
    const reg = new McpSessionRegistry();
    seed(reg, OWNER, 's1');
    // The whole point: leaking a session id must not leak account access.
    expect(() => reg.resolve('s1', OTHER)).toThrow(OwnerMismatchError);
  });

  it('rejects an unknown session id', () => {
    const reg = new McpSessionRegistry();
    expect(() => reg.resolve('nope', OWNER)).toThrow(UnknownSessionError);
  });

  it('expires idle sessions', () => {
    let clock = 1_000;
    const reg = new McpSessionRegistry({ now: () => clock, idleMs: 100 });
    seed(reg, OWNER, 's1');
    clock += 101;
    expect(() => reg.resolve('s1', OWNER)).toThrow(UnknownSessionError);
    expect(reg.size).toBe(0);
  });

  it('keeps a session alive while it is being used', () => {
    let clock = 1_000;
    const reg = new McpSessionRegistry({ now: () => clock, idleMs: 100 });
    seed(reg, OWNER, 's1');
    for (let i = 0; i < 5; i++) {
      clock += 60; // under the idle window each time
      expect(reg.resolve('s1', OWNER)).toBeTruthy();
    }
  });

  it('an expired session does not resurrect for its owner', () => {
    let clock = 1_000;
    const reg = new McpSessionRegistry({ now: () => clock, idleMs: 100 });
    seed(reg, OWNER, 's1');
    clock += 500;
    reg.sweep();
    expect(() => reg.resolve('s1', OWNER)).toThrow(UnknownSessionError);
  });

  it('closeAll empties the registry', async () => {
    const reg = new McpSessionRegistry();
    seed(reg, OWNER, 's1');
    seed(reg, OTHER, 's2');
    expect(reg.size).toBe(2);
    await reg.closeAll();
    expect(reg.size).toBe(0);
  });

  it('create wires a server and hands back a transport', () => {
    const reg = new McpSessionRegistry();
    const factory = vi.fn(() => makeServer());
    const transport = reg.create(OWNER, factory);
    expect(factory).toHaveBeenCalledOnce();
    expect(transport).toBeTruthy();
  });
});

describe('a transport that rejects on close', () => {
  it('does not produce an unhandled rejection during the sweep', async () => {
    // Unhandled rejections are fatal on modern Node, so before this was
    // guarded, one uncooperative transport killed the gateway during routine
    // idle cleanup. A fake whose close() always resolves cannot catch that.
    let clock = 1_000;
    const reg = new McpSessionRegistry({ now: () => clock, idleMs: 100 });
    seed(reg, OWNER, 's1', { rejectOnClose: true });
    clock += 500;

    const unhandled = await unhandledRejectionsDuring(() => reg.sweep());
    expect(unhandled).toEqual([]);
    expect(reg.size).toBe(0);
  });

  it('does not produce an unhandled rejection when an expired session is resolved', async () => {
    let clock = 1_000;
    const reg = new McpSessionRegistry({ now: () => clock, idleMs: 100 });
    seed(reg, OWNER, 's1', { rejectOnClose: true });
    clock += 500;

    const unhandled = await unhandledRejectionsDuring(() => {
      expect(() => reg.resolve('s1', OWNER)).toThrow(UnknownSessionError);
    });
    expect(unhandled).toEqual([]);
  });

  it('does not produce an unhandled rejection when evicted over the cap', async () => {
    const reg = new McpSessionRegistry({ maxPerOwner: 2 });
    seed(reg, OWNER, 's1', { rejectOnClose: true });
    seed(reg, OWNER, 's2', { rejectOnClose: true });

    const unhandled = await unhandledRejectionsDuring(() => internals(reg).evictOverCap(OWNER));
    expect(unhandled).toEqual([]);
  });
});

describe('per-owner session cap', () => {
  it('evicts the least recently seen session to stay under the cap', () => {
    const reg = new McpSessionRegistry({ now: () => 5_000, maxPerOwner: 3 });
    seed(reg, OWNER, 'old', { lastSeen: 100 });
    seed(reg, OWNER, 'mid', { lastSeen: 200 });
    seed(reg, OWNER, 'new', { lastSeen: 300 });

    internals(reg).evictOverCap(OWNER); // making room for a 4th

    expect(internals(reg).sessions.has('old')).toBe(false);
    expect(internals(reg).sessions.has('mid')).toBe(true);
    expect(internals(reg).sessions.has('new')).toBe(true);
  });

  it('never evicts another owner to make room', () => {
    const reg = new McpSessionRegistry({ now: () => 5_000, maxPerOwner: 1 });
    seed(reg, OTHER, 'theirs', { lastSeen: 1 }); // oldest overall
    seed(reg, OWNER, 'mine', { lastSeen: 900 });

    internals(reg).evictOverCap(OWNER);

    expect(internals(reg).sessions.has('theirs')).toBe(true);
    expect(internals(reg).sessions.has('mine')).toBe(false);
  });

  it('does nothing while the owner is under the cap', () => {
    const reg = new McpSessionRegistry({ now: () => 5_000, maxPerOwner: 4 });
    seed(reg, OWNER, 's1');
    seed(reg, OWNER, 's2');
    internals(reg).evictOverCap(OWNER);
    expect(reg.size).toBe(2);
  });
});

describe('sweep throttling', () => {
  /** Prime `lastSweep` so the throttle window is measured from a known point. */
  function primed(clock: () => number, idleMs: number): McpSessionRegistry {
    const reg = new McpSessionRegistry({ now: clock, idleMs });
    seed(reg, OWNER, 'keepalive');
    reg.resolve('keepalive', OWNER); // first call always sweeps
    return reg;
  }

  it('skips the full scan inside the throttle window', () => {
    let clock = 1_000;
    const reg = primed(() => clock, 100); // throttle = 50ms

    clock = 1_010;
    seed(reg, OWNER, 'stale', { lastSeen: 1 }); // already expired
    clock = 1_020; // 20ms since last sweep — under the throttle

    reg.resolve('keepalive', OWNER);
    // Still present: the O(n) scan was skipped, which is the whole point.
    expect(internals(reg).sessions.has('stale')).toBe(true);
  });

  it('still scans once the throttle window passes', () => {
    let clock = 1_000;
    const reg = primed(() => clock, 100);

    clock = 1_010;
    seed(reg, OWNER, 'stale', { lastSeen: 1 });
    clock = 1_060; // 60ms — past the 50ms throttle

    reg.resolve('keepalive', OWNER);
    expect(internals(reg).sessions.has('stale')).toBe(false);
  });

  it('refuses an expired session even when the scan is throttled', () => {
    // The bug a naive throttle introduces: skipping the scan must never mean
    // an expired session is still usable.
    let clock = 1_000;
    const reg = primed(() => clock, 100);

    clock = 1_010;
    seed(reg, OWNER, 'stale', { lastSeen: 1 });
    clock = 1_020; // inside the throttle window — no scan will run

    expect(() => reg.resolve('stale', OWNER)).toThrow(UnknownSessionError);
    expect(internals(reg).sessions.has('stale')).toBe(false);
  });
});

describe('sessionIdOf', () => {
  it('reads the header', () => {
    expect(sessionIdOf({ headers: { 'mcp-session-id': 'abc' } } as never)).toBe('abc');
  });

  it('treats absent and empty as no session', () => {
    expect(sessionIdOf({ headers: {} } as never)).toBeUndefined();
    expect(sessionIdOf({ headers: { 'mcp-session-id': '' } } as never)).toBeUndefined();
  });

  it('takes the first value when a header is repeated', () => {
    // Node exposes duplicated headers as an array; indexing a string by [0]
    // would silently yield a single character instead.
    expect(sessionIdOf({ headers: { 'mcp-session-id': ['abc', 'def'] } } as never)).toBe('abc');
  });
});

/**
 * Session-bound MCP transports.
 *
 * Roster used to build a fresh `Server` per HTTP request (`sessionIdGenerator:
 * undefined`). That is the cheapest way to run Streamable HTTP and it is fine
 * for a server that only ever ANSWERS — but it makes server→client requests
 * impossible, and the write gate is exactly that:
 *
 *   - the SDK records the client's capabilities only while handling
 *     `initialize`, so a per-request server always reported "no elicitation"
 *     and every write was refused, for every client, forever;
 *   - even bypassing that check cannot work, because the client's ANSWER to an
 *     elicitation arrives as a NEW POST. With no session it lands on a new
 *     transport whose pending-request map is empty, so the round trip can
 *     never complete.
 *
 * Verified live, not reasoned about: a real Claude Code client advertises
 * `elicitation: {}` in `initialize` (protocol 2025-11-25), yet a write through
 * the stateless server came back "this client cannot show a confirmation
 * prompt". The client was never the problem.
 *
 * So a session lasts as long as the client's connection, and the server that
 * completed the handshake is the one that later asks the human.
 *
 * Sessions are keyed by the id the SDK mints and PINNED to the owner that
 * authenticated the initialize. Every later request re-authenticates
 * independently and must resolve to that same owner: a session id is a routing
 * key, never a credential, so possessing one must not let a different caller
 * drive someone else's accounts.
 */

import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';

/** How long a session may sit idle before it is swept. */
export const SESSION_IDLE_MS = 30 * 60 * 1000;

/**
 * Ceiling on concurrent sessions for one owner.
 *
 * Generous for the real case (a person with several MCP clients open) and
 * finite for the bad one: `initialize` is the only unauthenticated-by-session
 * entry point, so without a cap a client that opens sessions and never uses
 * them grows the map for as long as it keeps asking.
 */
export const MAX_SESSIONS_PER_OWNER = 32;

interface Session {
  transport: StreamableHTTPServerTransport;
  server: Server;
  ownerId: string;
  lastSeen: number;
}

/**
 * Close a session's transport and server without letting a rejection escape.
 *
 * Unhandled rejections are FATAL on modern Node (verified: v23 exits 1), so a
 * bare `void transport.close()` in the idle sweep means one uncooperative
 * transport takes the whole gateway down during routine cleanup. Nothing here
 * is recoverable and nothing downstream waits on it, so swallowing is right —
 * crashing is not.
 */
function closeQuietly(session: Session): void {
  void session.transport.close().catch(() => undefined);
  void session.server.close().catch(() => undefined);
}

export class OwnerMismatchError extends Error {
  constructor() {
    super('Session belongs to a different owner');
    this.name = 'OwnerMismatchError';
  }
}

export class UnknownSessionError extends Error {
  constructor() {
    super('Unknown or expired MCP session');
    this.name = 'UnknownSessionError';
  }
}

export interface SessionRegistryOptions {
  /** Injectable so tests can advance time without sleeping. */
  now?: () => number;
  idleMs?: number;
  maxPerOwner?: number;
}

export class McpSessionRegistry {
  private readonly sessions = new Map<string, Session>();
  private readonly now: () => number;
  private readonly idleMs: number;
  private readonly maxPerOwner: number;
  /** When the last full scan ran, so `resolve` stays O(1) in the common case. */
  private lastSweep = 0;

  constructor(opts: SessionRegistryOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.idleMs = opts.idleMs ?? SESSION_IDLE_MS;
    this.maxPerOwner = opts.maxPerOwner ?? MAX_SESSIONS_PER_OWNER;
  }

  get size(): number {
    return this.sessions.size;
  }

  /**
   * Create a session for an `initialize` request.
   *
   * `createServer` receives nothing but the owner: the server is bound to the
   * caller for the whole session, so tenancy cannot drift between requests.
   */
  create(ownerId: string, createServer: () => Server): StreamableHTTPServerTransport {
    // Sweep unconditionally here, not through `maybeSweep`. `initialize` is the
    // one path that ADDS without ever reading, so if it never scans, a client
    // that opens sessions and abandons them is never cleaned up after — the
    // expiry only fires on `resolve`, which such a client never calls.
    this.sweep();

    const server = createServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        this.evictOverCap(ownerId);
        this.sessions.set(sessionId, { transport, server, ownerId, lastSeen: this.now() });
      },
      // Both this and `onclose` fire on a clean shutdown (the SDK's DELETE
      // handler calls onsessionclosed, then close() in a finally). The delete
      // is idempotent, and `onclose` is the only path that closes the SERVER —
      // so neither is redundant with the other.
      onsessionclosed: (sessionId) => {
        this.sessions.delete(sessionId);
      },
    });
    transport.onclose = () => {
      const id = transport.sessionId;
      if (id) this.sessions.delete(id);
      void server.close().catch(() => undefined);
    };
    // A failed wiring leaves a transport that can never carry a message, so drop
    // the session rather than leaving a dead entry behind — and never let the
    // rejection reach the process, where it would be fatal.
    void server.connect(transport).catch(() => {
      const id = transport.sessionId;
      if (id) this.sessions.delete(id);
      void transport.close().catch(() => undefined);
    });
    return transport;
  }

  /**
   * Make room for one more session belonging to `ownerId`.
   *
   * Evicts least-recently-used first: the sessions a real user is actually
   * typing into are the ones most recently seen, so a flood of fresh abandoned
   * sessions displaces itself rather than the live client.
   */
  private evictOverCap(ownerId: string): void {
    const mine = [...this.sessions.entries()].filter(([, s]) => s.ownerId === ownerId);
    if (mine.length < this.maxPerOwner) return;
    mine.sort((a, b) => a[1].lastSeen - b[1].lastSeen);
    for (const [id, session] of mine.slice(0, mine.length - this.maxPerOwner + 1)) {
      this.sessions.delete(id);
      closeQuietly(session);
    }
  }

  /**
   * Look up an existing session for a subsequent request.
   *
   * Throws rather than returning null so a caller cannot forget the owner
   * check: the only way to obtain a transport is to present a matching owner.
   */
  resolve(sessionId: string, ownerId: string): StreamableHTTPServerTransport {
    this.maybeSweep();
    const session = this.sessions.get(sessionId);
    if (!session) throw new UnknownSessionError();
    // Checked per session and NOT left to the sweep. The sweep is throttled, so
    // between scans an expired session would otherwise still answer — turning a
    // performance optimisation into an expiry bug.
    if (this.isExpired(session)) {
      this.sessions.delete(sessionId);
      closeQuietly(session);
      throw new UnknownSessionError();
    }
    if (session.ownerId !== ownerId) throw new OwnerMismatchError();
    session.lastSeen = this.now();
    return session.transport;
  }

  private isExpired(session: Session): boolean {
    return session.lastSeen < this.now() - this.idleMs;
  }

  /**
   * Scan at most twice per idle window.
   *
   * The full scan is O(n) and reclaiming a dead session a few minutes late
   * costs nothing, so paying for it on every single request is waste — while
   * the caller's own session is still checked exactly, every time.
   */
  private maybeSweep(): void {
    if (this.now() - this.lastSweep < this.idleMs / 2) return;
    this.sweep();
  }

  /** Drop sessions whose client went away without a clean shutdown. */
  sweep(): void {
    this.lastSweep = this.now();
    for (const [id, session] of this.sessions) {
      if (this.isExpired(session)) {
        this.sessions.delete(id);
        closeQuietly(session);
      }
    }
  }

  async closeAll(): Promise<void> {
    const all = [...this.sessions.values()];
    // Cleared BEFORE awaiting the closes on purpose: a request arriving mid
    // shutdown should fail fast with "unknown session" rather than be handed a
    // transport that is in the middle of closing.
    this.sessions.clear();
    await Promise.all(
      all.map(async (s) => {
        await s.transport.close().catch(() => undefined);
        await s.server.close().catch(() => undefined);
      }),
    );
  }
}

/** Session id header, per the Streamable HTTP spec. */
export function sessionIdOf(req: IncomingMessage): string | undefined {
  const raw = req.headers['mcp-session-id'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value && value.length > 0 ? value : undefined;
}

/** Shared error shape for the two session failures the HTTP layer surfaces. */
export function sessionErrorResponse(err: unknown, res: ServerResponse): boolean {
  if (err instanceof UnknownSessionError) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'session_not_found' }));
    return true;
  }
  if (err instanceof OwnerMismatchError) {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'forbidden' }));
    return true;
  }
  return false;
}

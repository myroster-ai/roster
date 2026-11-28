/**
 * One-time connect tickets: how a BROWSER reaches the connect flow.
 *
 * The problem this solves is narrow and was only exposed by turning real auth
 * on. `roster_connect_account` hands the user a first-party URL to open, and
 * `GET /connect/:provider` derived the owner from the `Authorization` header —
 * which is fine for an MCP client and impossible for a browser, because a
 * typed-in navigation carries no such header. Under bearer auth that route
 * therefore 401s every human who follows the link it was built for.
 *
 * The fix moves the owner-bound work to the one place that IS authenticated:
 * the tool call. `startForBrowser` mints the `state` and the provider authorize
 * URL there, keeps the authorize URL server-side, and returns only an opaque
 * ticket. The browser presents the ticket; the gateway redeems it and redirects.
 *
 * What that preserves, which was the original design's whole point: the
 * authorize URL — and therefore `state`, the single thing binding the eventual
 * callback to an owner — never appears in a tool result or a transcript.
 *
 * What it does NOT solve, stated plainly because the ticket is a bearer
 * credential and it would be dishonest to imply otherwise: whoever can read the
 * tool result before the ticket expires can open the link themselves and
 * approve with THEIR provider account, which then lands under this owner's
 * alias. That is the same exposure the pre-auth design already had, bounded
 * here by single use and a short TTL, and visible after the fact because
 * `roster_list_accounts` reports the connected account's email. Closing it
 * properly needs the callback to be confirmed from inside the authenticated MCP
 * session — deliberately not done here.
 *
 * In-memory, for the same reasons and with the same consequence as
 * PendingAuthorizationStore: no restart survival, no sharing across replicas.
 * It needs a shared store before the gateway runs on more than one process.
 */

import { randomBytes } from 'node:crypto';

/**
 * Ticket lifetime.
 *
 * Short on purpose: the window in which a leaked link is useful is exactly this
 * long. Long enough that a user can read the assistant's message, switch to a
 * browser, and sign in to the provider if they are not already.
 */
export const TICKET_TTL_MS = 5 * 60 * 1000;

/** Operations between memory sweeps — see `maybeSweep`. */
const SWEEP_EVERY = 100;

export interface Clock {
  now(): number;
}

interface Entry {
  authorizeUrl: string;
  createdAt: number;
}

export class ConnectTicketStore {
  private readonly entries = new Map<string, Entry>();
  private opsSinceSweep = 0;

  constructor(
    private readonly clock: Clock,
    private readonly ttlMs: number = TICKET_TTL_MS,
  ) {}

  /**
   * Store an authorize URL and return the ticket that redeems it.
   *
   * 256 bits from the CSPRNG. The ticket is the only credential the redeem
   * route asks for, so it has to be unguessable in the same way `state` is.
   */
  mint(authorizeUrl: string): string {
    this.maybeSweep();
    const ticket = randomBytes(32).toString('base64url');
    this.entries.set(ticket, { authorizeUrl, createdAt: this.clock.now() });
    return ticket;
  }

  /**
   * Single-use: redeeming consumes the ticket, so a second click — or a replay
   * by someone who found the URL in a history file — finds nothing. Expiry is
   * checked on the entry itself rather than relying on the sweep, so a stale
   * ticket never resolves even between sweeps.
   */
  redeem(ticket: string): string | undefined {
    this.maybeSweep();
    const hit = this.entries.get(ticket);
    if (!hit) return undefined;
    this.entries.delete(ticket);
    if (this.clock.now() - hit.createdAt > this.ttlMs) return undefined;
    return hit.authorizeUrl;
  }

  get size(): number {
    this.sweep();
    return this.entries.size;
  }

  /**
   * Bounded the same way PendingAuthorizationStore is: sweeping on every
   * operation would make each connect O(N), so correctness lives in `redeem`
   * checking the entry's own age and this only exists to reclaim memory.
   */
  private maybeSweep(): void {
    if (++this.opsSinceSweep < SWEEP_EVERY) return;
    this.sweep();
  }

  private sweep(): void {
    this.opsSinceSweep = 0;
    const cutoff = this.clock.now() - this.ttlMs;
    for (const [ticket, entry] of this.entries) {
      if (entry.createdAt < cutoff) this.entries.delete(ticket);
    }
  }
}

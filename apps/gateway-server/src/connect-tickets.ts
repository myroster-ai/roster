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
 * Opening the link does not use it. The browser first gets a page that names
 * whose Roster the account will join, the provider and the alias, and only its
 * Continue button (a POST from that page) redeems the ticket. Two things follow:
 *
 *  - A link someone else made reads as theirs. Without the page, a person sent
 *    another Roster user's link would land on the provider's consent screen,
 *    approve with their own account, and hand it to that other user. With it,
 *    they see the other user's name first.
 *  - Link previews cannot spend it. Chat apps and mail scanners fetch links
 *    with GET as soon as they are pasted; a GET only reads the ticket.
 *
 * What it still does NOT solve, stated plainly because the ticket is a bearer
 * credential: whoever reads the tool result before the ticket expires can open
 * the link, see the right name, and approve with THEIR provider account, which
 * then lands under this owner's alias. That is bounded by single use and a
 * short TTL, and visible after the fact because `roster_list_accounts` reports
 * the connected account's email. Closing it properly needs the callback to be
 * confirmed from inside the authenticated MCP session — deliberately not done
 * here.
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

/**
 * Most unused tickets one owner may hold, for the same reason as
 * MAX_PENDING_PER_OWNER: past it the owner's oldest goes, so the newest link
 * always works and a loop cannot grow the store.
 */
export const MAX_TICKETS_PER_OWNER = 20;

/** Operations between memory sweeps — see `maybeSweep`. */
const SWEEP_EVERY = 100;

export interface Clock {
  now(): number;
}

/** What a ticket stands for. Fixed in the authenticated tool call that minted it. */
export interface ConnectTarget {
  /** The provider's consent page, with `state` in it. Never shown to anyone. */
  authorizeUrl: string;
  ownerId: string;
  /** Connector id. */
  provider: string;
  alias: string;
  /** The flow's `state`, which names the browser's connect cookie. */
  state: string;
  /**
   * That cookie's value. Handed only to the browser that redeems the ticket,
   * and kept in plain here until then, because that browser needs it; the
   * pending authorization keeps only its digest. Redeeming drops the ticket.
   */
  browserNonce: string;
}

/** What the confirm page may show about a ticket: who, which provider, which name. */
export type ConnectTicketView = Pick<ConnectTarget, 'ownerId' | 'provider' | 'alias'>;

/** What redeeming a ticket gives the browser: where to go, and the cookie to carry there. */
export type BrowserStart = Pick<ConnectTarget, 'authorizeUrl' | 'state' | 'browserNonce'>;

interface Entry extends ConnectTarget {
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
  mint(target: ConnectTarget): string {
    this.maybeSweep();
    this.makeRoomFor(target.ownerId);
    const ticket = randomBytes(32).toString('base64url');
    this.entries.set(ticket, { ...target, createdAt: this.clock.now() });
    return ticket;
  }

  /**
   * Read a ticket without using it: what the confirm page shows. A GET of the
   * link lands here, so a link preview fetching it leaves the ticket intact.
   */
  peek(ticket: string): ConnectTicketView | undefined {
    this.maybeSweep();
    const hit = this.live(ticket);
    if (!hit) return undefined;
    return {
      ownerId: hit.ownerId,
      provider: hit.provider,
      alias: hit.alias,
    };
  }

  /**
   * Single-use: redeeming consumes the ticket, so a second click — or a replay
   * by someone who found the URL in a history file — finds nothing. Expiry is
   * checked on the entry itself rather than relying on the sweep, so a stale
   * ticket never resolves even between sweeps.
   */
  redeem(ticket: string): BrowserStart | undefined {
    this.maybeSweep();
    const hit = this.live(ticket);
    this.entries.delete(ticket);
    if (!hit) return undefined;
    return { authorizeUrl: hit.authorizeUrl, state: hit.state, browserNonce: hit.browserNonce };
  }

  /** Drop the owner's oldest tickets until one more fits under the cap. */
  private makeRoomFor(ownerId: string): void {
    const own = [...this.entries].filter(([, e]) => e.ownerId === ownerId);
    if (own.length < MAX_TICKETS_PER_OWNER) return;
    own.sort(([, a], [, b]) => a.createdAt - b.createdAt);
    for (const [ticket] of own.slice(0, own.length - MAX_TICKETS_PER_OWNER + 1)) {
      this.entries.delete(ticket);
    }
  }

  /** The entry, unless it is missing or past its lifetime. */
  private live(ticket: string): Entry | undefined {
    const hit = this.entries.get(ticket);
    if (!hit || this.clock.now() - hit.createdAt > this.ttlMs) return undefined;
    return hit;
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

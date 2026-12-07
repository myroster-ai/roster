/**
 * Approval links: how a person approves a change from a client that cannot
 * show Roster's confirmation prompt.
 *
 * The write gate asks through MCP elicitation, so the prompt appears in front
 * of the person and the model cannot answer it. ChatGPT does not show those
 * prompts, and the gate refused every write there. With this, it hands out a
 * link instead. The link opens a page on this Roster that names the account
 * and everything that will be sent; the change happens when the person
 * approves it there, and not before.
 *
 * WHAT KEEPS THE MODEL FROM APPROVING ITS OWN CHANGE. The model reads the link,
 * and some assistants drive a browser of their own (ChatGPT's agent mode), so
 * knowing the link cannot be enough. The page also asks for something only the
 * person holds: their Roster API token, which no assistant that signs in
 * through the browser is given. Once they have entered it, the browser may keep
 * a signed cookie for 30 days, so that later approvals are one click. The
 * cookie is HttpOnly and scoped to /approve, and it stops working when the
 * person's API token is replaced, because it carries a fingerprint of their
 * entry, as a sign-in does (sign-in.ts).
 *
 * WHAT THE LINK IS. A one-time, ten-minute ticket for one change, bound to the
 * owner whose tool call made it. Approving it as anyone else is refused and
 * leaves the ticket in place, so a stranger cannot spend it. Like connect
 * tickets, it lives in memory: a restart drops pending changes, and nothing was
 * written for them.
 */

import { hkdfSync, randomBytes } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { redactSecrets } from '@roster/redaction';
import { fingerprintOf } from './sign-in.js';
import { matchToken, type TokenEntry, type TokenRefusal } from './token-auth.js';
import type { ApprovalLinks, ApprovalOutcome, WriteRequest } from './write-gate.js';

/** How long a link works. Long enough to read the message and switch to a browser. */
export const APPROVAL_TTL_MS = 10 * 60 * 1000;

/** The cookie that remembers who approves in this browser, and for how long. */
export const APPROVER_COOKIE = 'roster_approver';
export const APPROVER_DAYS = 30;

/**
 * Pending changes kept per person. A model that asks again and again gets the
 * oldest dropped, not unbounded memory. The rate limiter already caps writes
 * at 10 a minute per account.
 */
const MAX_PENDING_PER_OWNER = 20;

/** What the page may show about a pending change. */
export interface PendingChangeView {
  ownerId: string;
  /** The person whose Roster this is: their name in ROSTER_TOKENS. */
  ownerName: string;
  request: Omit<WriteRequest, 'perform'>;
  expiresAt: number;
  /**
   * It was sent here because its person approves with a passkey, so only a
   * passkey decides it, even if their passkeys are removed meanwhile.
   */
  passkeyOnly: boolean;
}

export type Decision = 'approve' | 'decline';

export type DecideResult =
  | { kind: 'expired' }
  | { kind: 'not-yours'; ownerName: string }
  | { kind: 'declined' }
  | { kind: 'done'; outcome: ApprovalOutcome };

interface Pending {
  ownerId: string;
  request: WriteRequest;
  perform: () => Promise<ApprovalOutcome>;
  createdAt: number;
  /** Attempts to decide it that did not prove who was deciding. */
  failures: number;
  passkeyOnly: boolean;
}

/**
 * Attempts to decide one change that may fail before it is dropped: a wrong
 * token, or a passkey answer that did not confirm it. (Sending none is not an
 * attempt: a browser whose remembered approval expired does that.) Guessing is hopeless
 * anyway (a token is 256 bits, a passkey answer cannot be forged); this keeps
 * each change from being something to keep trying against.
 */
export const MAX_FAILED_ATTEMPTS = 5;

export interface WriteApprovalsOptions {
  /** This Roster's public origin, e.g. https://roster.example.com. */
  publicOrigin: string;
  /** ROSTER_SIGN_IN_KEY. The cookie key is derived from it, for this use only. */
  key: Uint8Array;
  entries: readonly TokenEntry[];
  now?: () => number;
  ttlMs?: number;
  /** One line per event worth logging. Never a token, never an argument. */
  onEvent?: (line: string) => void;
}

export class WriteApprovals implements ApprovalLinks {
  readonly publicOrigin: string;
  private readonly pending = new Map<string, Pending>();
  private readonly entries: readonly TokenEntry[];
  private readonly cookieKey: Uint8Array;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly onEvent: (line: string) => void;

  constructor(opts: WriteApprovalsOptions) {
    this.publicOrigin = new URL(opts.publicOrigin).origin;
    this.entries = opts.entries;
    this.cookieKey = new Uint8Array(
      hkdfSync('sha256', opts.key, new Uint8Array(0), 'roster:approvals:v1:approver', 32),
    );
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? APPROVAL_TTL_MS;
    this.onEvent = opts.onEvent ?? (() => {});
  }

  /** Whether the page's cookie should be sent over https only. */
  get secureCookie(): boolean {
    return this.publicOrigin.startsWith('https:');
  }

  /**
   * Keep a change until the person decides, and return the link to the page.
   *
   * 256 random bits: the ticket names the change, and guessing one must be
   * as hopeless as guessing a token, even though a ticket alone approves
   * nothing.
   */
  offer(
    ownerId: string,
    request: WriteRequest & { perform: () => Promise<ApprovalOutcome> },
    opts: { passkeyOnly?: boolean } = {},
  ): { url: string; expiresInMinutes: number } {
    this.sweep();
    const mine = [...this.pending.entries()].filter(([, p]) => p.ownerId === ownerId);
    if (mine.length >= MAX_PENDING_PER_OWNER) {
      const [oldest] = mine.sort(([, a], [, b]) => a.createdAt - b.createdAt)[0] ?? [];
      if (oldest) this.pending.delete(oldest);
    }
    const ticket = randomBytes(32).toString('base64url');
    const { perform, ...shown } = request;
    this.pending.set(ticket, {
      ownerId,
      request: shown,
      perform,
      createdAt: this.now(),
      failures: 0,
      passkeyOnly: opts.passkeyOnly ?? false,
    });
    this.onEvent(
      `approvals: link made for ${this.nameOf(ownerId)}: ${shown.tool} on ${shown.provider} ` +
        `"${shown.alias}"`,
    );
    return {
      url: `${this.publicOrigin}/approve?t=${ticket}`,
      expiresInMinutes: Math.round(this.ttlMs / 60_000),
    };
  }

  /** Read a pending change without deciding it. A GET of the link lands here. */
  peek(ticket: string): PendingChangeView | undefined {
    const hit = this.live(ticket);
    if (!hit) return undefined;
    return {
      ownerId: hit.ownerId,
      ownerName: this.nameOf(hit.ownerId),
      request: hit.request,
      expiresAt: hit.createdAt + this.ttlMs,
      passkeyOnly: hit.passkeyOnly,
    };
  }

  /** Check a token typed into the page, exactly as a request's token is checked. */
  checkToken(token: string): { entry: TokenEntry } | { refusal: TokenRefusal } {
    const result = matchToken(this.entries, token.trim());
    if ('refusal' in result) {
      this.onEvent(
        `approvals: a token entered on the approval page was refused (${result.refusal})`,
      );
    }
    return result;
  }

  /** The value of the cookie that lets this browser approve as `entry`. */
  rememberValue(entry: TokenEntry): Promise<string> {
    const nowSeconds = Math.floor(this.now() / 1000);
    return new SignJWT({ use: 'approver', tok: fingerprintOf(entry) })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(this.publicOrigin)
      .setSubject(entry.name)
      .setIssuedAt(nowSeconds)
      .setExpirationTime(nowSeconds + APPROVER_DAYS * 24 * 60 * 60)
      .sign(this.cookieKey);
  }

  /** Who this browser's cookie approves as, if it is valid and its token unchanged. */
  async approverFromCookie(value: string | undefined): Promise<TokenEntry | undefined> {
    if (!value || value.length > 2048) return undefined;
    let payload;
    try {
      ({ payload } = await jwtVerify(value, this.cookieKey, {
        algorithms: ['HS256'],
        issuer: this.publicOrigin,
        currentDate: new Date(this.now()),
        requiredClaims: ['sub', 'exp', 'use', 'tok'],
      }));
    } catch {
      return undefined;
    }
    if (payload.use !== 'approver') return undefined;
    const entry = this.entries.find((candidate) => candidate.name === payload.sub);
    return entry && fingerprintOf(entry) === payload.tok ? entry : undefined;
  }

  /**
   * Approve or decline a pending change, as `approver`.
   *
   * Someone else's approval is refused and the change stays pending, so a
   * stranger holding the link can neither approve nor use it up. Otherwise the
   * ticket is spent before the change runs: a double click runs it once.
   */
  async decide(ticket: string, approver: TokenEntry, decision: Decision): Promise<DecideResult> {
    const hit = this.live(ticket);
    if (!hit) return { kind: 'expired' };
    const ownerName = this.nameOf(hit.ownerId);
    if (hit.ownerId !== approver.ownerId) {
      this.onEvent(
        `approvals: ${approver.name} tried to decide a change for ${ownerName}; refused`,
      );
      return { kind: 'not-yours', ownerName };
    }
    this.pending.delete(ticket);
    const what = `${hit.request.tool} on ${hit.request.provider} "${hit.request.alias}"`;
    if (decision === 'decline') {
      this.onEvent(`approvals: ${ownerName} declined ${what}`);
      return { kind: 'declined' };
    }
    let outcome: ApprovalOutcome;
    try {
      outcome = await hit.perform();
    } catch (err) {
      outcome = {
        ok: false,
        detail: redactSecrets(err instanceof Error ? err.message : String(err)),
      };
    }
    this.onEvent(`approvals: ${ownerName} approved ${what}; ${outcome.ok ? 'done' : 'it failed'}`);
    return { kind: 'done', outcome };
  }

  /**
   * Count a failed attempt to decide a change. The last one allowed drops it,
   * and nothing is changed. "gone" when there was no change to count against:
   * decided already, expired, or never there.
   */
  failedAttempt(ticket: string): 'counted' | 'dropped' | 'gone' {
    const hit = this.live(ticket);
    if (!hit) return 'gone';
    hit.failures += 1;
    if (hit.failures < MAX_FAILED_ATTEMPTS) return 'counted';
    this.pending.delete(ticket);
    this.onEvent(
      `approvals: a change for ${this.nameOf(hit.ownerId)} was dropped after ` +
        `${MAX_FAILED_ATTEMPTS} attempts that did not confirm it`,
    );
    return 'dropped';
  }

  /**
   * The person a change belongs to, to decide it as once their passkey has
   * confirmed it (approval-routes.ts). Never from anything the browser sent.
   */
  ownerEntry(ownerId: string): TokenEntry | undefined {
    return this.entries.find((entry) => entry.ownerId === ownerId);
  }

  private nameOf(ownerId: string): string {
    return this.entries.find((entry) => entry.ownerId === ownerId)?.name ?? 'someone';
  }

  private live(ticket: string): Pending | undefined {
    if (ticket.length === 0 || ticket.length > 100) return undefined;
    const hit = this.pending.get(ticket);
    if (!hit || this.now() - hit.createdAt > this.ttlMs) return undefined;
    return hit;
  }

  /** Drop expired changes. Runs when a link is made, which is when memory grows. */
  private sweep(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [ticket, hit] of this.pending)
      if (hit.createdAt < cutoff) this.pending.delete(ticket);
  }
}

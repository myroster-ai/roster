/**
 * Server-enforced confirmation for write tools.
 *
 * Until now `mutates: true` was declared on every write tool and consumed by
 * nothing: asking the model to create an issue simply created one, in whichever
 * workspace the alias happened to point at. For a router whose entire job is
 * choosing between accounts, "did the right thing in the wrong workspace" is the
 * characteristic failure, so the confirmation names the ACCOUNT — alias and
 * email — not just the tool.
 *
 * The gate uses MCP elicitation, which puts the prompt in front of the HUMAN via
 * their client. That distinction matters: a two-phase token handshake would be
 * satisfied by the model calling itself back, which is theatre. If the client
 * cannot elicit, the write is REFUSED rather than executed — a security gate
 * that silently degrades to "allow" is not a gate.
 */

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ErrorCode, McpError, type RequestId } from '@modelcontextprotocol/sdk/types.js';

export interface WriteRequest {
  provider: string;
  alias: string;
  accountEmail: string | null;
  tool: string;
  args: Record<string, unknown>;
  /**
   * What this action does to the account, when "a WRITE" undersells it.
   *
   * Disconnect is the case that forced this: it drops the stored credential and
   * revokes it at the provider, which is irreversible, and a prompt describing
   * that as a write invites the same shrug as creating an issue. Omitted for
   * ordinary connector writes, which really are just writes.
   *
   * Slots in after "Roster is about to " and before the account, so it carries
   * its OWN trailing preposition: "…revoke Roster's access to".
   */
  impact?: string;
  /**
   * The account could be set to trusted, so this prompt would not appear for
   * this tool. True for a connector's own write tools only: roster_call and the
   * account tools ask on a trusted account too, so offering trust there would
   * promise something it does not do.
   */
  trustable?: boolean;
  /**
   * Make the change. Given by the caller so that, when the client cannot show
   * a prompt, the change can wait for approval on a page and run from there
   * (write-approvals.ts). Never called by a confirmer that only says yes or no.
   */
  perform?: () => Promise<ApprovalOutcome>;
}

/** How a change made from the approval page went, as the page tells the person. */
export interface ApprovalOutcome {
  ok: boolean;
  /** Shown on the page when it failed. Never contains credentials. */
  detail: string;
}

/** Where a change goes to wait for approval on a page. See write-approvals.ts. */
export interface ApprovalLinks {
  offer(
    ownerId: string,
    request: WriteRequest & { perform: () => Promise<ApprovalOutcome> },
  ): { url: string; expiresInMinutes: number };
}

export interface WriteDecision {
  approved: boolean;
  /** Shown to the model when refused. Never contains credentials. */
  reason?: string;
}

export interface WriteConfirmer {
  confirm(req: WriteRequest): Promise<WriteDecision>;
}

/** Human-readable account label. Email disambiguates two aliases of one person. */
export function describeAccount(req: WriteRequest): string {
  return req.accountEmail ? `${req.alias} (${req.accountEmail})` : req.alias;
}

/**
 * How long a person has to answer the prompt.
 *
 * Stated here instead of left to the SDK's default, because the refusal that
 * follows quotes it, and a number that changed with a dependency upgrade would
 * turn that sentence into a lie.
 *
 * Four minutes, not the SDK's 60 seconds: a person working in several sessions
 * is often in another one when the prompt appears. Not longer, because nothing
 * is sent on the open response while the prompt waits, and proxies close a
 * response that has been silent for a while. Railway, where the team install
 * runs, closes one after 5 minutes with no data, and Claude Code gives up on a
 * remote tool call after 5 minutes with neither a result nor progress
 * (CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT).
 */
export const CONFIRM_TIMEOUT_MS = 4 * 60_000;

/** The timeout as people say it, for the refusal that quotes it. */
const CONFIRM_TIMEOUT_WORDS = `${CONFIRM_TIMEOUT_MS / 60_000} minutes`;

/**
 * What to tell the person who is tired of the prompt, in their own words.
 *
 * On the prompt itself, because that is where someone approving their tenth
 * change in a row is looking, and nowhere else would they learn trust exists.
 * It names the provider as well as the account: aliases are per provider, and
 * "work" is as likely to be a mailbox as a Linear workspace.
 */
function trustHint(provider: string, alias: string): string {
  return `Tired of these? Tell your assistant: trust ${provider} ${alias}`;
}

/** Longest argument shown, name included. The middle of a longer one is cut. */
const MAX_ARGUMENT_CHARS = 120;
/** Of a cut argument, how much of its end is kept. */
const KEPT_END_CHARS = 40;
/** Longest tool name shown. `roster_call` passes on whatever name the model gave. */
const MAX_TOOL_CHARS = 80;
/** Of a cut tool name, how much of its end is kept: all of "(through roster_call)". */
const KEPT_TOOL_END_CHARS = 30;

/**
 * Remove the characters that change how text reads without being seen.
 *
 * Format characters (`\p{Cf}`: bidirectional overrides such as U+202E,
 * zero-width spaces and joiners) and the rest of Unicode's default-ignorable
 * set (Hangul fillers, variation selectors, the combining grapheme joiner). An
 * override can make `gro.elpmaxe@` display as `@example.org`, and a run of
 * Hangul fillers is a wide blank that does not collapse like spaces do, so it
 * can push the rest of a line out of view.
 *
 * Used for everything a person approves: the prompt and the approval page.
 */
export function withoutInvisible(text: string): string {
  return text.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu, '');
}

/**
 * Put text on one line: line breaks and control characters become a space, and
 * invisible characters go.
 *
 * Everything shown in the prompt passes through here. An argument value is
 * whatever the model sent, and so are an argument's name and the tool name
 * given to `roster_call`; without this, any of them could add lines of its own
 * to the prompt or push the real ones out of view.
 */
function oneLine(text: string): string {
  return withoutInvisible(text)
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
}

/**
 * Cut text longer than `max` in the middle, and say how much is not shown.
 *
 * The middle, because the end of a path names the thing acted on
 * (`…/workers/scripts/prod`) and a body's closing part is as telling as its
 * opening. The count is there so a cut is never mistaken for the whole: what
 * is approved is the call as sent, not the part on screen.
 */
function cut(text: string, max: number, keepEnd: number): string {
  // Counted in characters, not UTF-16 units, so a cut never splits an emoji
  // or another character outside the Basic Multilingual Plane in two.
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const hidden = (n: number) => `…[${n} not shown]…`;
  // The marker's own length depends on the count; size the head for the
  // longest it can be.
  const head = max - keepEnd - hidden(chars.length).length;
  const shown = (from: number, to?: number) => chars.slice(from, to).join('');
  return `${shown(0, head)}${hidden(chars.length - head - keepEnd)}${shown(-keepEnd)}`;
}

function showArgument(name: string, value: unknown): string {
  const text = oneLine(
    `${name}: ${typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value))}`,
  );
  return cut(text, MAX_ARGUMENT_CHARS, KEPT_END_CHARS);
}

/**
 * The tool and its arguments, as at most two lines.
 *
 * Argument VALUES are included because "create an issue" is not enough to decide
 * on: the title and team are the decision. They share one line, shortest first,
 * so that an id or a team is read before a long body and is not cut off by it.
 * The line starts with how many there are, so a row the terminal cuts short
 * still says that something follows.
 */
export function summariseWrite(req: WriteRequest): string {
  // Every argument the call will send is shown. Roster's own `account` never
  // reaches here (the caller leaves it out, and the first line names it); an
  // `account` inside `roster_call`'s arguments goes to the provider, so it
  // is shown like any other.
  const shown = Object.entries(req.args)
    .map(([k, v]) => showArgument(k, v))
    .sort((a, b) => a.length - b.length);
  return [
    `Tool: ${cut(oneLine(req.tool), MAX_TOOL_CHARS, KEPT_TOOL_END_CHARS)}`,
    ...(shown.length ? [`Arguments (${shown.length}): ${shown.join(' · ')}`] : []),
  ].join('\n');
}

/**
 * The whole prompt: which account, which tool, which arguments, and a question.
 *
 * Four lines at most, and that is a measured limit, not a matter of taste.
 * Claude Code gives a prompt about four rows: a longer message is shown as its
 * first three lines and "+N more lines". The earlier layout ran to nine, so the
 * arguments this gate exists to show were never on screen. Each line is also
 * cut at the width of the terminal, which is why the account comes first.
 */
export function confirmationMessage(req: WriteRequest): string {
  return [
    // The preposition belongs to the phrase, not to the template: an impact
    // reads "…revoke Roster's access TO business", a plain write reads
    // "perform a WRITE ON business". Appending a fixed " on " here instead
    // produced "…access to on business (work@example.com)".
    oneLine(`Roster is about to ${req.impact ?? 'perform a WRITE on'} ${describeAccount(req)}.`),
    summariseWrite(req),
    // "Approve?" first, so a terminal that cuts the line keeps the question.
    req.trustable ? oneLine(`Approve? ${trustHint(req.provider, req.alias)}`) : 'Approve?',
  ].join('\n');
}

/** When it cannot be told whether the person approves with a passkey. */
const CANNOT_TELL_HOW: WriteDecision = {
  approved: false,
  reason:
    'Roster could not check how this person approves changes, so nothing was ' +
    'changed. Try again in a moment.',
};

/**
 * Confirmer that asks the human through the MCP client.
 *
 * `toolCallId` is the id of the tool call being confirmed, and the prompt is
 * sent as part of the response to that call. Without it the transport sends
 * the prompt on the client's listening stream instead, and drops it without an
 * error when that stream is not open: a client opens it in the background and
 * may not have finished, or may never open one. Nobody is asked, and the write
 * waits for an answer until the request times out.
 *
 * The response to a tool call is the one stream that is certain to be open
 * while the call is being handled, so both callers in server.ts pass the id.
 */
export class ElicitWriteConfirmer implements WriteConfirmer {
  constructor(
    private readonly server: Server,
    private readonly toolCallId?: RequestId,
    /**
     * Approval pages, when this Roster has them (sign-in on). Used when the
     * client cannot show a prompt, and for a person who approves with a
     * passkey; the owner is the session's, never the model's.
     */
    private readonly links?: { approvals: ApprovalLinks; ownerId: string },
    /**
     * Whether this session's person approves only with a passkey, on the
     * approval page (passkeys.ts). Asked for every change, because a passkey
     * can be registered while a session is open.
     */
    private readonly passkeyRequired?: () => Promise<boolean>,
  ) {}

  private clientCanElicit(): boolean {
    const caps = this.server.getClientCapabilities();
    return caps?.elicitation !== undefined;
  }

  /** Whether this person approves with a passkey; undefined when it cannot be told. */
  private async passkeyCheck(): Promise<boolean | undefined> {
    try {
      return (await this.passkeyRequired?.()) ?? false;
    } catch {
      return undefined;
    }
  }

  async confirm(req: WriteRequest): Promise<WriteDecision> {
    const passkey = await this.passkeyCheck();
    // Not knowing must not become the prompt the passkey replaced.
    if (passkey === undefined) return CANNOT_TELL_HOW;
    // A passkey is asked for on the page only. The prompt is not offered to
    // this person at all: an assistant running its own client could answer it.
    if (passkey) return this.onThePage(req, 'passkey');
    if (!this.clientCanElicit()) return this.onThePage(req, 'no-prompt');

    let result;
    try {
      result = await this.server.elicitInput(
        {
          message: confirmationMessage(req),
          // No fields requested, deliberately. This asked for a REQUIRED boolean
          // `approve` IN ADDITION to the accept/decline action, on the reasoning
          // that two confirmations are safer than one. Against a real client they
          // are not: Claude Code renders a boolean as a checkbox, `required`
          // blocks acceptance until it is toggled, and pressing Accept therefore
          // did nothing but report "This field is required". The headline safety
          // feature looked broken, which is the way a safety feature most easily
          // ends up disabled.
          //
          // It bought no safety either. Someone who presses Accept has approved;
          // MCP's `action` is precisely that yes/no channel, and everything other
          // than "accept" is still refused below. What has to be right is that
          // the MESSAGE names the account, the tool and the arguments — and it
          // does, which is what the user actually reads.
          requestedSchema: { type: 'object', properties: {} },
        },
        { relatedRequestId: this.toolCallId, timeout: CONFIRM_TIMEOUT_MS },
      );
    } catch (err) {
      // A transport failure, timeout, or a client that advertised elicitation
      // but cannot honour it must not become an approval.
      if (err instanceof McpError && err.code === ErrorCode.RequestTimeout) {
        // The commonest way to get here is a person who was looking elsewhere.
        // "MCP error -32001" tells them nothing; how long they had, and that
        // asking again is all it takes, does.
        return {
          approved: false,
          reason:
            `Nobody answered the confirmation prompt within ${CONFIRM_TIMEOUT_WORDS}. ` +
            `Ask again when you are ready to answer it.` +
            // The person may be working elsewhere and will keep missing it.
            // A model told only "ask again" asks again; told this, it can say
            // how to stop the prompts.
            (req.trustable
              ? ` If they would rather not be asked for each change on the ${req.provider} ` +
                `account "${req.alias}", ` +
                `tell them they can trust this account: roster_set_account_mode with ` +
                `mode "trusted", which asks them once.`
              : ''),
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      return { approved: false, reason: `Confirmation could not be obtained: ${message}` };
    }

    if (result.action !== 'accept') {
      return {
        approved: false,
        reason: result.action === 'decline' ? 'The user declined this write.' : 'Cancelled.',
      };
    }
    // A passkey registered while the prompt was open (it can wait four
    // minutes) takes over: the accept came from the prompt the passkey
    // replaces, so the change goes to the page instead.
    const passkeyNow = await this.passkeyCheck();
    if (passkeyNow === undefined) return CANNOT_TELL_HOW;
    if (passkeyNow) return this.onThePage(req, 'passkey');
    // Reaching here means action === 'accept', which IS the approval. The
    // fail-closed property is unchanged and lives in the checks above: decline,
    // cancel, an unrecognised action, a transport error, a timeout, a client
    // without elicitation, or a passkey all refuse. The only path to true is a
    // human pressing Accept on a prompt that named the account and the arguments.
    return { approved: true };
  }

  /**
   * Leave the change waiting on the approval page, or refuse it when there is
   * none. Either way it is not performed now.
   */
  private onThePage(req: WriteRequest, why: 'passkey' | 'no-prompt'): WriteDecision {
    if (this.links && req.perform) {
      const { url, expiresInMinutes } = this.links.approvals.offer(this.links.ownerId, {
        ...req,
        perform: req.perform,
      });
      const lead =
        why === 'passkey'
          ? `This person approves changes with a passkey, on Roster's approval page.`
          : `This client cannot show Roster's confirmation prompt, so the person approves ` +
            `this change on a page instead.`;
      return {
        approved: false,
        reason:
          `${lead} Give them this link: ${url} . It names the account and everything ` +
          `that will be sent. The change is made when they approve it there, not now, ` +
          `and they may decline. The link works once, for ${expiresInMinutes} minutes. ` +
          `Do not open it yourself.`,
      };
    }
    // Fail CLOSED. Executing unconfirmed would restore exactly the behaviour
    // this gate exists to remove, and doing so silently would be worse than
    // refusing: the user would never learn the gate was inert.
    return {
      approved: false,
      reason:
        why === 'passkey'
          ? `This person approves changes only with a passkey, on Roster's approval page, ` +
            `and this Roster has no approval page (its sign-in is off). Nothing was changed. ` +
            `The operator can turn sign-in back on; removing the passkey ` +
            `("roster passkey <name> --reset") needs sign-in on as well.`
          : `This client cannot show a confirmation prompt (no MCP elicitation support), ` +
            `so Roster will not perform writes through it. Read-only tools still work.`,
    };
  }
}

/** Used when nothing wired a confirmer: refuse rather than assume. */
export class DenyWriteConfirmer implements WriteConfirmer {
  async confirm(): Promise<WriteDecision> {
    return {
      approved: false,
      reason: 'No confirmation channel is configured, so writes are refused.',
    };
  }
}

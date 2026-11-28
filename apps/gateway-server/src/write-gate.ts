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
import type { RequestId } from '@modelcontextprotocol/sdk/types.js';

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
 * Summarise what is about to happen, for the confirmation prompt.
 *
 * Argument VALUES are included because "create an issue" is not enough to decide
 * on — the title and team are the decision. Long values are truncated so a large
 * markdown body cannot bury the account name the user is meant to check.
 */
export function summariseWrite(req: WriteRequest): string {
  const parts = Object.entries(req.args)
    .filter(([k]) => k !== 'account')
    .map(([k, v]) => {
      const s = typeof v === 'string' ? v : JSON.stringify(v);
      const shown = s.length > 120 ? `${s.slice(0, 117)}…` : s;
      return `  ${k}: ${shown}`;
    });
  return [
    `Tool: ${req.tool}`,
    `Account: ${describeAccount(req)}`,
    ...(parts.length ? ['Arguments:', ...parts] : []),
  ].join('\n');
}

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
  ) {}

  private clientCanElicit(): boolean {
    const caps = this.server.getClientCapabilities();
    return caps?.elicitation !== undefined;
  }

  async confirm(req: WriteRequest): Promise<WriteDecision> {
    if (!this.clientCanElicit()) {
      // Fail CLOSED. Executing unconfirmed would restore exactly the behaviour
      // this gate exists to remove, and doing so silently would be worse than
      // refusing: the user would never learn the gate was inert.
      return {
        approved: false,
        reason:
          `This client cannot show a confirmation prompt (no MCP elicitation support), ` +
          `so Roster will not perform writes through it. Read-only tools still work.`,
      };
    }

    let result;
    try {
      result = await this.server.elicitInput(
        {
          message:
            // The preposition belongs to the phrase, not to the template: an
            // impact reads "…revoke Roster's access TO business", a plain write
            // reads "perform a WRITE ON business". Appending a fixed " on " here
            // instead produced "…access to on business (work@example.com)".
            `Roster is about to ${req.impact ?? 'perform a WRITE on'} ${describeAccount(req)}.\n\n` +
            `${summariseWrite(req)}\n\nApprove?`,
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
        { relatedRequestId: this.toolCallId },
      );
    } catch (err) {
      // A transport failure, timeout, or a client that advertised elicitation
      // but cannot honour it must not become an approval.
      const message = err instanceof Error ? err.message : String(err);
      return { approved: false, reason: `Confirmation could not be obtained: ${message}` };
    }

    if (result.action !== 'accept') {
      return {
        approved: false,
        reason: result.action === 'decline' ? 'The user declined this write.' : 'Cancelled.',
      };
    }
    // Reaching here means action === 'accept', which IS the approval. The
    // fail-closed property is unchanged and lives in the check above: decline,
    // cancel, an unrecognised action, a transport error, a timeout, or a client
    // without elicitation all refuse. The only path to true is a human pressing
    // Accept on a prompt that named the account and the arguments.
    return { approved: true };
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

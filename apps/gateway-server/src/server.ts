/**
 * The Roster MCP server (low-level, so we can forward arbitrary upstream tool
 * schemas without re-signing them).
 *
 * A fresh server is built per request bound to the resolved owner — matching the
 * stateless direction of the 2026-07-28 MCP spec. Management tools are
 * always present; connector tools + owner-scoped account listing appear when the
 * router/account service are wired in (Step 2+). With no deps it degrades to the
 * Step 0 management-only surface.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type RequestId,
} from '@modelcontextprotocol/sdk/types.js';
import { AliasTakenError, type AccountService } from '@roster/accounts';
import { isWriteMode, WRITE_MODES } from '@roster/core-domain';
import type { PasskeyStore } from '@roster/db';
import { CONNECT_TOOL, type ConnectorRouter, type ToolAnnotations } from './connector-router';
import { assertValidAlias, type ConnectFlow } from './connect-flow';
import type { RevokeService } from './revoke-service';
import type { ServerIdentity } from './brand';
import { redactSecrets } from '@roster/redaction';
import { ElicitWriteConfirmer, type ApprovalLinks, type WriteConfirmer } from './write-gate';
import { VERSION } from './version';
import { RateLimitedError, type RateLimiter } from './rate-limit';

export interface RosterContext {
  ownerId: string;
  /**
   * How to obtain human approval for a write. Per-request, not per-process:
   * it is bound to the MCP session that asked, which is the only channel that
   * reaches the actual user.
   */
  confirmWrite?: WriteConfirmer;
}

export interface RosterServerDeps {
  router?: ConnectorRouter;
  accounts?: AccountService;
  /** The limiter the router uses, so Roster's own tools share the budget. */
  rateLimiter?: RateLimiter;
  connectFlow?: ConnectFlow;
  /** Provider-side token revocation on disconnect. Absent = local delete only. */
  revoker?: RevokeService;
  /** Connectors this build has that this install has not switched on. */
  notEnabled?: readonly NotEnabledConnector[];
  /**
   * Approval pages for clients that cannot show a prompt. Present when
   * sign-in is on; without it those clients are refused every change.
   */
  approvals?: ApprovalLinks;
  /**
   * Who approves with a passkey (passkeys.ts). Present whenever accounts are
   * stored, sign-in or not: a person with a passkey is then refused every
   * change rather than asked in the prompt.
   */
  passkeys?: Pick<PasskeyStore, 'hasAny'>;
}

/** A connector that exists but cannot be used here until it is set up. */
export interface NotEnabledConnector {
  id: string;
  displayName: string;
  /** What whoever runs Roster has to do, in a sentence or two. No secrets. */
  setup: string;
}

/**
 * Why `provider` cannot be connected here, for someone who asked for it by name.
 *
 * "Unknown connector" is true and useless to a person who read that Roster
 * supports Gmail and asked for it: the connector exists, it is just not set up
 * on this install. So the two cases get different answers, and both say what
 * can be connected right now.
 */
function describeMissingConnector(provider: string, deps: RosterServerDeps): string {
  const ids = (deps.router?.providers() ?? []).map((p) => p.id);
  const available = ids.length
    ? `Available on this Roster now: ${ids.join(', ')}.`
    : 'No connector is available on this Roster.';
  const off = deps.notEnabled?.find((c) => c.id === provider);
  if (off) return `${off.displayName} is not set up on this Roster. ${off.setup} ${available}`;
  return `Roster has no connector called "${provider}". ${available}`;
}

/** The account a mutating management tool is about to act on. */
interface ManagementTarget {
  provider: string;
  alias: string;
  accountEmail: string | null;
  /** Which account the alias named when the person was asked. */
  accountId: string;
}

interface ManagementTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** MCP hints for clients and directories. `mutates` is what Roster enforces. */
  annotations: ToolAnnotations;
  /**
   * Whether this tool needs human confirmation. REQUIRED, not optional —
   * that is the entire point.
   *
   * The connector side declares `mutates?: true` and omission means read-only,
   * which is a fine default for a tool that forwards a provider's own read. It
   * is not fine here: management tools act on Roster itself, the most
   * destructive thing Roster can do lives on this list, and "nobody wrote
   * `mutates`" is indistinguishable from "somebody decided it was safe". Making
   * the field mandatory means a new management tool cannot be added without
   * someone answering the question.
   */
  mutates: boolean;
  /**
   * For mutating tools: which account the confirmation prompt must name.
   *
   * Resolved BEFORE the handler runs, so the prompt can carry the email rather
   * than just an alias — "did the right thing to the wrong account" is the same
   * failure the connector write gate exists to prevent, and disconnecting the
   * wrong one cannot be undone.
   */
  resolveTarget?: (
    args: Record<string, unknown>,
    ctx: RosterContext,
    deps: RosterServerDeps,
  ) => Promise<ManagementTarget | null>;
  /**
   * Phrase for the prompt headline, e.g. "DISCONNECT and REVOKE access to". A
   * function when the wording depends on the arguments.
   */
  impact?: string | ((args: Record<string, unknown>) => string);
  handler: (
    args: Record<string, unknown>,
    ctx: RosterContext,
    deps: RosterServerDeps,
  ) => Promise<unknown>;
}

/**
 * The caller's own account named by `provider` and `account`, with its email
 * for the prompt, or null.
 *
 * Owner-scoped listing, so this cannot confirm the existence of another
 * tenant's alias. An alias that is not here resolves to null and the call
 * fails WITHOUT prompting: the user is not asked about something that was
 * never going to happen.
 */
async function ownAccount(
  args: Record<string, unknown>,
  ctx: RosterContext,
  deps: RosterServerDeps,
): Promise<ManagementTarget | null> {
  if (!deps.accounts) return null;
  const provider = String(args.provider ?? '');
  const alias = String(args.account ?? '');
  const found = (await deps.accounts.listAccounts(ctx.ownerId)).find(
    (a) => a.provider === provider && a.alias === alias,
  );
  if (!found) return null;
  const accountId = await deps.accounts.accountIdOf({ ownerId: ctx.ownerId, provider, alias });
  return accountId ? { provider, alias, accountEmail: found.accountEmail, accountId } : null;
}

/**
 * Why an approved action must not run, or undefined when it may.
 *
 * The prompt can wait four minutes and the approval page ten. Meanwhile the
 * account can be renamed and its name given to another one, and disconnecting
 * that other one by mistake cannot be undone. So the name is looked up again
 * and must still point to the account the person was asked about.
 */
async function changedSinceApproval(
  target: ManagementTarget | null,
  ctx: RosterContext,
  deps: RosterServerDeps,
): Promise<string | undefined> {
  if (!target || !deps.accounts) return undefined;
  const { provider, alias } = target;
  const now = await deps.accounts.accountIdOf({ ownerId: ctx.ownerId, provider, alias });
  return now === target.accountId
    ? undefined
    : `"${alias}" (${provider}) is no longer the account this was approved for, so nothing was changed.`;
}

const MANAGEMENT_TOOLS: ManagementTool[] = [
  {
    name: 'roster_list_accounts',
    description:
      'List the accounts connected for the current user: provider, alias, email, status, ' +
      'and writeMode: "ask" (each write asks first), "read-only" (writes are refused) or ' +
      '"trusted" (its write tools run without asking).',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    mutates: false,
    // Owner-scoped, secrets-free DTOs. Empty when no account service is wired.
    handler: async (_args, ctx, deps) =>
      deps.accounts ? deps.accounts.listAccounts(ctx.ownerId) : [],
  },
  {
    name: 'roster_list_providers',
    description: 'List the apps Roster can connect (the plug-and-play catalog).',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    mutates: false,
    handler: async (_args, _ctx, deps) => (deps.router ? deps.router.providers() : []),
  },
  {
    name: CONNECT_TOOL,
    description:
      'Start connecting an account. Returns a URL the USER must open in a browser ' +
      'to approve access; the account appears under the chosen alias once they do.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: 'Connector id, e.g. "linear".' },
        alias: {
          type: 'string',
          description: 'Name to drive this account by afterwards, e.g. "business".',
        },
      },
      required: ['provider', 'alias'],
    },
    // Starts a connection the person finishes in their browser. It can register
    // Roster as a client with the provider, hence open-world.
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    /**
     * NOT gated, decided explicitly rather than by omission.
     *
     * This returns a URL and creates a pending authorization. It cannot read,
     * change or destroy anything: the account only exists after the user opens
     * that URL in their own browser and approves on the PROVIDER's consent
     * screen, which is a stronger confirmation than an elicitation prompt and
     * is the one that actually grants access.
     *
     * Gating it would also make Roster unusable on a client without elicitation
     * — no way to connect a first account — while protecting nothing. The tool
     * to watch is the one that destroys access, and that one is gated.
     */
    mutates: false,
    // Returns a FIRST-PARTY url, never the provider's authorize URL and never a
    // token. The authorize URL carries the OAuth `state`, which is the only
    // thing binding the eventual callback to an owner — anyone who read it out
    // of a tool result or transcript could approve with their own provider
    // account and have it stored under this owner.
    //
    // This call is the last point at which the owner is known: it arrived on a
    // verified bearer token, and the browser that finishes the flow will not
    // have one. So `startForBrowser` mints `state` HERE, against ctx.ownerId,
    // and returns a single-use ticket standing in for the authorize URL.
    handler: async (args, ctx, deps) => {
      if (!deps.connectFlow) {
        throw new Error('Connecting accounts is not configured on this server.');
      }
      const provider = String(args.provider ?? '');
      const alias = String(args.alias ?? '');
      if (deps.router && !deps.router.providers().some((p) => p.id === provider)) {
        throw new Error(describeMissingConnector(provider, deps));
      }
      const started = await deps.connectFlow.startForBrowser({
        // From the verified session, never from args — otherwise a caller could
        // attach an account to somebody else by naming their owner id.
        ownerId: ctx.ownerId,
        provider,
        alias,
      });
      return {
        provider,
        alias,
        connectUrl: started.connectUrl,
        expiresInSec: started.expiresInSec,
        next:
          `Ask the user to open this URL in their browser to approve access. It is ` +
          `single-use and expires in ${Math.floor(started.expiresInSec / 60)} minutes; ` +
          `call this tool again for a fresh one. Once approved, use account: "${alias}".`,
      };
    },
  },
  {
    name: 'roster_disconnect_account',
    description:
      'Disconnect a connected account by alias. Roster stops being able to use it; ' +
      'the alias becomes free to connect again.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: 'Connector id, e.g. "linear".' },
        account: { type: 'string', description: 'Alias to disconnect, e.g. "business".' },
      },
      required: ['provider', 'account'],
    },
    // Drops the stored credential and revokes it at the provider: final.
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    /**
     * The most destructive tool Roster exposes, and at one time the only
     * unprompted one.
     *
     * Verified live on 2026-08-04: it deleted a real connected account with no
     * confirmation shown, in the same session where creating a Linear issue DID
     * prompt. That inconsistency is the tell — a user who has seen the gate
     * reasonably assumes it covers everything destructive.
     */
    mutates: true,
    impact: "DISCONNECT and revoke Roster's access to",
    resolveTarget: ownAccount,
    handler: async (args, ctx, deps) => {
      if (!deps.accounts) return { error: 'No account store configured.' };
      // Owner from the verified context, never from args — otherwise a caller
      // could disconnect someone else's account by naming their alias.
      const key = {
        ownerId: ctx.ownerId,
        provider: String(args.provider ?? ''),
        alias: String(args.account ?? ''),
      };

      // Revoke BEFORE deleting. The tokens are what revocation needs, so
      // deleting first would destroy the only means of performing it.
      let revocation = null;
      if (deps.revoker) {
        const tokens = await deps.accounts.tokensForRevocation(key);
        revocation = await deps.revoker.revoke(key.provider, tokens);
      }

      // Runs even when revocation failed. Refusing to disconnect during a
      // provider outage would leave the credential stored AND live — strictly
      // worse than dropping our copy and saying what is still outstanding.
      const r = await deps.accounts.disconnect(key);
      return {
        ...r,
        disconnected: true,
        revoked: revocation?.revoked ?? false,
        note: revocation
          ? revocation.detail
          : 'Roster deleted its copy. Provider-side revocation is not configured on this server.',
      };
    },
  },
  {
    name: 'roster_rename_account',
    description:
      'Rename a connected account, e.g. "work" to "acme". Only the name changes: ' +
      'the account stays connected and nothing has to be approved at the provider again.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: 'Connector id, e.g. "gmail".' },
        account: { type: 'string', description: 'Current alias, e.g. "work".' },
        new_name: {
          type: 'string',
          description: 'New alias: letters, digits, hyphen or underscore, at most 63.',
        },
      },
      required: ['provider', 'account', 'new_name'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    /**
     * Gated, although nothing is lost: a rename changes which name every later
     * call, prompt and saved instruction refers to, and the person should
     * decide that, not the model.
     */
    mutates: true,
    impact: 'RENAME',
    // The new name is checked before the prompt, so nobody is asked to approve
    // a rename that would then fail.
    resolveTarget: async (args, ctx, deps) => {
      const newName = String(args.new_name ?? '');
      assertValidAlias(newName);
      const target = await ownAccount(args, ctx, deps);
      if (target && newName !== target.alias && deps.accounts) {
        const taken = (await deps.accounts.listAccounts(ctx.ownerId)).some(
          (a) => a.provider === target.provider && a.alias === newName,
        );
        if (taken) throw new AliasTakenError(target.provider, newName);
      }
      return target;
    },
    handler: async (args, ctx, deps) => {
      if (!deps.accounts) return { error: 'No account store configured.' };
      const renamed = await deps.accounts.rename(
        {
          // From the verified context, never from args.
          ownerId: ctx.ownerId,
          provider: String(args.provider ?? ''),
          alias: String(args.account ?? ''),
        },
        String(args.new_name ?? ''),
      );
      return {
        ...renamed,
        renamed: true,
        next: `Use account: "${renamed.alias}" from now on.`,
      };
    },
  },
  {
    name: 'roster_set_account_mode',
    description:
      'Set what Roster may do on a connected account. "ask" (the default) asks before ' +
      'each write. "read-only" refuses every write to it, with no prompt, so picking it by ' +
      'mistake changes nothing. "trusted" lets its write tools run without asking, until ' +
      'set back; roster_call still asks. Only use this when the user asks for it.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: 'Connector id, e.g. "gmail".' },
        account: { type: 'string', description: 'Alias, e.g. "work".' },
        mode: {
          type: 'string',
          enum: [...WRITE_MODES],
          description: '"ask", "read-only" or "trusted".',
        },
      },
      required: ['provider', 'account', 'mode'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    /**
     * Gated in both directions. Turning writes back on is the change that
     * matters: a model misled by something it read must not be able to unlock
     * an account on its own. Making one read-only asks too, so the person, not
     * the model, decides which accounts they can no longer change through Roster.
     */
    mutates: true,
    // Says what the new mode does, because that is what is being approved.
    impact: (args) =>
      args.mode === 'trusted'
        ? 'set the WRITE MODE to TRUSTED, so changes AND DELETES go through WITHOUT ASKING, for'
        : args.mode === 'read-only'
          ? 'set the WRITE MODE to READ-ONLY for'
          : 'set the WRITE MODE back to ASK for',
    // The mode is checked before the prompt, so nobody is asked to approve a
    // change that would then fail.
    resolveTarget: async (args, ctx, deps) => {
      if (!isWriteMode(args.mode)) {
        throw new Error(`mode must be one of: ${WRITE_MODES.join(', ')}.`);
      }
      return ownAccount(args, ctx, deps);
    },
    handler: async (args, ctx, deps) => {
      if (!deps.accounts) return { error: 'No account store configured.' };
      if (!isWriteMode(args.mode)) {
        throw new Error(`mode must be one of: ${WRITE_MODES.join(', ')}.`);
      }
      const set = await deps.accounts.setWriteMode(
        {
          // From the verified context, never from args.
          ownerId: ctx.ownerId,
          provider: String(args.provider ?? ''),
          alias: String(args.account ?? ''),
        },
        args.mode,
      );
      return {
        ...set,
        next:
          set.writeMode === 'read-only'
            ? `Writes to "${set.alias}" are now refused without asking. Reading still works.`
            : set.writeMode === 'trusted'
              ? `Writes to "${set.alias}" now go through without asking, until the mode is set ` +
                'back. roster_call and the account tools still ask.'
              : `Writes to "${set.alias}" ask the user first again.`,
      };
    },
  },
];

const byName = new Map(MANAGEMENT_TOOLS.map((t) => [t.name, t]));

/**
 * Management tools as the MCP list presents them.
 *
 * Shared with `roster stdio`, which has to advertise the same tools and must
 * not keep a second copy of the names and schemas.
 */
export function managementToolDescriptors(): Array<{
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
}> {
  return MANAGEMENT_TOOLS.map(({ name, description, inputSchema, annotations }) => ({
    name,
    description,
    inputSchema,
    annotations,
  }));
}

/** An error tool result. `isError` so the model cannot read a refusal as success. */
function errorResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * Ask the human before a destructive management tool runs.
 *
 * Returns a refusal result to send back, or null to proceed. Deliberately the
 * SAME `ElicitWriteConfirmer` the connector router uses — a second confirmation
 * path would be a second place for the fail-closed behaviour to be subtly
 * different, and "the gate exists but not on this route" is the bug being fixed.
 */
async function confirmManagement(
  tool: ManagementTool,
  args: Record<string, unknown>,
  ctx: RosterContext,
  deps: RosterServerDeps,
  server: Server,
  toolCallId: RequestId,
): Promise<CallToolResult | null> {
  const target = tool.resolveTarget ? await tool.resolveTarget(args, ctx, deps) : null;
  if (tool.resolveTarget && !target) {
    // Nothing to act on. Failing here means an unknown or foreign alias never
    // produces a prompt — the user is not asked to approve something that was
    // never going to happen, and a wrong answer cannot leak whether someone
    // else's alias exists.
    return errorResult(
      `No connected account matches provider "${String(args.provider ?? '')}" and ` +
        `alias "${String(args.account ?? '')}". Nothing was changed.`,
    );
  }

  const confirmer = ctx.confirmWrite ?? elicitingConfirmer(server, toolCallId, ctx, deps);
  const decision = await confirmer.confirm({
    provider: target?.provider ?? String(args.provider ?? ''),
    alias: target?.alias ?? String(args.account ?? ''),
    accountEmail: target?.accountEmail ?? null,
    tool: tool.name,
    // The account is the prompt's first line already; the rest are shown.
    args: withoutAccount(args),
    impact: typeof tool.impact === 'function' ? tool.impact(args) : tool.impact,
    // Run from the approval page, if it comes to that. The same handler, with
    // the owner from this verified session.
    perform: async () => {
      const changed = await changedSinceApproval(target, ctx, deps);
      if (changed) return { ok: false, detail: changed };
      return { ok: true, detail: JSON.stringify(await tool.handler(args, ctx, deps)) };
    },
  });

  if (!decision.approved) {
    return errorResult(`Not performed. ${decision.reason ?? 'Not confirmed.'}`);
  }
  const changed = await changedSinceApproval(target, ctx, deps);
  return changed ? errorResult(`Not performed. ${changed}`) : null;
}

function withoutAccount(args: Record<string, unknown>): Record<string, unknown> {
  const { account: _named, ...rest } = args;
  return rest;
}

/** Ask through the client, and fall back to an approval page when one is set up. */
function elicitingConfirmer(
  server: Server,
  toolCallId: RequestId,
  ctx: RosterContext,
  deps: RosterServerDeps,
): ElicitWriteConfirmer {
  const { passkeys } = deps;
  return new ElicitWriteConfirmer(
    server,
    toolCallId,
    deps.approvals ? { approvals: deps.approvals, ownerId: ctx.ownerId } : undefined,
    passkeys ? () => passkeys.hasAny(ctx.ownerId) : undefined,
  );
}

export function createRosterServer(
  ctx: RosterContext,
  deps: RosterServerDeps = {},
  /**
   * Display metadata (title, website, icons) merged into the MCP `Implementation`
   * record. Separate from `deps` because it is identity rather than a service,
   * and optional so the protocol path never depends on branding being wired up.
   */
  identity: ServerIdentity = {},
): Server {
  const server = new Server(
    { name: 'roster', version: VERSION, ...identity },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...managementToolDescriptors(), ...(deps.router ? deps.router.toolDescriptors() : [])],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra): Promise<CallToolResult> => {
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;

    const management = byName.get(req.params.name);
    if (management) {
      // Before any prompt, as for connector tools: throttling after asking
      // would turn the limit into a way to keep asking.
      const limit = deps.rateLimiter?.checkAccountTool(ctx.ownerId, management.mutates);
      if (limit && !limit.allowed) return errorResult(new RateLimitedError(limit).message);
      try {
        // The gate runs HERE, before the handler, not inside it. Inside would
        // put confirmation after `tokensForRevocation` and possibly after the
        // provider revoke call — so declining would still have destroyed
        // access, which is unrecoverable and precisely the wrong order.
        if (management.mutates) {
          const refusal = await confirmManagement(
            management,
            args,
            ctx,
            deps,
            server,
            extra.requestId,
          );
          if (refusal) return refusal;
        }
        const result = await management.handler(args, ctx, deps);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        // A name that is not allowed, a connector that is not set up, a
        // provider that did not answer: these are answers to the request, and
        // the assistant can act on them. Thrown, they reach the client as a
        // protocol error ("-32603 Internal error"), which reads as Roster being
        // broken. The connector tools already answer this way (see
        // ConnectorRouter.fail); the wording goes through the same redaction.
        return errorResult(redactSecrets(err instanceof Error ? err.message : String(err)));
      }
    }

    if (deps.router?.handles(req.params.name)) {
      // The confirmer needs the live server to elicit, and the id of this call
      // to send the prompt with its response, so it is attached here rather
      // than by the caller that built `ctx`.
      return deps.router.call(req.params.name, args, {
        ...ctx,
        confirmWrite: ctx.confirmWrite ?? elicitingConfirmer(server, extra.requestId, ctx, deps),
      });
    }

    throw new Error(`Unknown tool: ${req.params.name}`);
  });

  return server;
}

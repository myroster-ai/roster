/**
 * ConnectorRouter — curated flat forwarding.
 *
 * Exposes each connector's curated tools under their Roster-facing names, each
 * augmented with a required `account` alias param, plus a `roster_call` escape
 * hatch for the long tail. On a call it:
 *   1. takes owner_id from the VERIFIED context — never from tool args;
 *   2. resolves the aliased account to a fresh token (owner-scoped);
 *   3. strips the Roster-only `account` param and forwards to the upstream,
 *      reshaping the arguments first when the tool declares `upstreamArgs`;
 *   4. redacts the result before it can reach the model or logs.
 *
 * Every error is returned as an `isError` tool result with a safe, redacted
 * message rather than thrown — the model should see "account not found", not a
 * broken transport.
 */

import {
  upstreamArguments,
  upstreamToolName,
  type ConnectorDefinition,
  type ConnectorRegistry,
  type ConnectorToolSpec,
  type UpstreamCaller,
} from '@roster/connector-sdk';
import { AccountService, AccountUnavailableError, type ResolvedAccount } from '@roster/accounts';
import { redactSecrets } from '@roster/redaction';
import type { ToolAnnotations as McpToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { RosterContext } from './server';
import { DenyWriteConfirmer } from './write-gate';
import { RateLimitedError, type RateLimiter } from './rate-limit';

const ROSTER_CALL = 'roster_call';
/** The management tool that connects an account, named in what an assistant is told. */
export const CONNECT_TOOL = 'roster_connect_account';

/**
 * MCP tool annotations: hints a client or directory may show or act on.
 *
 * Hints only. They describe the tool, not the account, and Roster enforces
 * nothing with them: the approval prompt and read-only accounts are decided by
 * `mutates` and the account's write mode, on the server.
 */
export type ToolAnnotations = Omit<McpToolAnnotations, 'title' | 'readOnlyHint' | 'openWorldHint'> &
  Required<Pick<McpToolAnnotations, 'readOnlyHint' | 'openWorldHint'>>;

export interface ToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
}

/**
 * Whether a tool is a read: only an explicit `mutates: false`. Anything else
 * is a write everywhere it matters (annotations, argument checks, the gate).
 * The connector SDK refuses a tool without a boolean, and this is the second
 * line: whatever got past it is treated as a write.
 */
function isRead(spec: ConnectorToolSpec | null | undefined): boolean {
  return spec?.mutates === false;
}

/**
 * Hints for a connector tool. Every one reaches an outside app, so all are
 * open-world. A write states whether it can delete or overwrite; a read has
 * nothing to state there.
 *
 * A write that does not say counts as destructive, which is also the MCP
 * default: the safe guess for a client is the cautious one.
 */
export function connectorToolAnnotations(spec: ConnectorToolSpec): ToolAnnotations {
  if (isRead(spec)) return { readOnlyHint: true, openWorldHint: true };
  return {
    readOnlyHint: false,
    destructiveHint: spec.destructive !== false,
    idempotentHint: false,
    openWorldHint: true,
  };
}

export interface ToolResult {
  // Index signature keeps this structurally assignable to the MCP SDK's
  // passthrough CallToolResult.
  [x: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError: boolean;
}

export interface ProviderInfo {
  id: string;
  displayName: string;
  tools: string[];
}

interface Resolved {
  def: ConnectorDefinition;
  spec: ConnectorToolSpec | null; // null when reached via roster_call (raw upstream tool)
  upstreamTool: string;
  /** What the upstream receives. `forwardArgs` is what the person is shown. */
  upstreamArgs: Record<string, unknown>;
}

export class ConnectorRouter {
  constructor(
    private readonly registry: ConnectorRegistry,
    private readonly accounts: AccountService,
    private readonly upstream: UpstreamCaller,
    /** Absent = unlimited. Wired in production; omitted by tests about routing. */
    private readonly rateLimiter?: RateLimiter,
  ) {}

  /** Catalog for roster_list_providers (no secrets). */
  providers(): ProviderInfo[] {
    return this.registry.list().map((d) => ({
      id: d.id,
      displayName: d.displayName,
      tools: d.tools.map((t) => t.name),
    }));
  }

  /** MCP tool descriptors: every curated tool + the roster_call escape hatch. */
  toolDescriptors(): ToolDescriptor[] {
    return connectorToolDescriptors(this.registry);
  }

  handles(name: string): boolean {
    if (name === ROSTER_CALL) return true;
    return this.registry.list().some((d) => d.tools.some((t) => t.name === name));
  }

  async call(name: string, args: Record<string, unknown>, ctx: RosterContext): Promise<ToolResult> {
    // Hoisted so the catch path can also strip the exact token — an upstream
    // that THROWS may echo it in the exception message, which pattern-based
    // redaction alone would miss for an unrecognized token shape.
    let injectedToken = '';
    try {
      const { provider, alias, forwardArgs, resolved } = this.plan(name, args);
      const mutating = isMutating(name, resolved.spec);

      // Checked BEFORE the account is resolved, so a flood costs nothing: no
      // database round trip, no decryption, and — critically — no confirmation
      // prompt. Rate limiting a write after prompting would turn throttling into
      // a way to spam the user.
      if (this.rateLimiter) {
        const decision = this.rateLimiter.check(
          { ownerId: ctx.ownerId, provider, alias },
          mutating,
        );
        if (!decision.allowed) return this.fail(new RateLimitedError(decision), injectedToken);
      }

      // owner_id comes ONLY from the verified context.
      const account = await this.accounts.getAccessToken({
        ownerId: ctx.ownerId,
        provider,
        alias,
      });
      injectedToken = account.accessToken;

      // Confirmation happens AFTER the account resolves, so the prompt can name
      // the email, and BEFORE anything reaches the provider. An unknown alias
      // therefore fails without ever bothering the user.
      if (mutating) {
        // A read-only account refuses before the prompt, not after it. The
        // point of the mode is that a wrong account pick never reaches a person
        // who might approve it out of habit.
        if (account.writeMode === 'read-only') {
          return this.fail(new WriteRefusedError(readOnlyReason(provider, alias)), injectedToken);
        }
        // A trusted account's own write tools, its listed deletes included, run
        // without a prompt: the person approved that once, when they set the
        // mode. roster_call still asks, because it reaches any tool the
        // provider has, and Roster cannot tell what an unlisted one does.
        const approvedByTrust = account.writeMode === 'trusted' && name !== ROSTER_CALL;
        if (!approvedByTrust) {
          const confirmer = ctx.confirmWrite ?? new DenyWriteConfirmer();
          const decision = await confirmer.confirm({
            provider,
            alias,
            accountEmail: account.accountEmail,
            // For the escape hatch the name that matters is the one being
            // forwarded: "roster_call" says nothing about what will happen.
            tool: name === ROSTER_CALL ? `${resolved.upstreamTool} (through ${ROSTER_CALL})` : name,
            args: forwardArgs,
            // Trust would skip this prompt for the tool, so the prompt can say so.
            trustable: name !== ROSTER_CALL,
            // For a change approved later on a page. The account is resolved
            // again then, so an access token that expired meanwhile is renewed,
            // and the owner is still the one from this verified call.
            perform: async () => {
              let token = '';
              try {
                const fresh = await this.accounts.getAccessToken({
                  ownerId: ctx.ownerId,
                  provider,
                  alias,
                });
                token = fresh.accessToken;
                // Up to ten minutes may have passed on the approval page.
                // Worded for the person reading that page.
                const changed = changedSinceApproval(account, fresh, provider, alias);
                if (changed) return { ok: false, detail: changed };
                const later = await this.upstream.call({
                  connectorId: resolved.def.id,
                  tool: resolved.upstreamTool,
                  args: resolved.upstreamArgs,
                  upstream: resolved.def.upstream,
                  accessToken: token,
                });
                const shown = this.ok(later.content, later.isError, token);
                return { ok: !later.isError, detail: shown.content[0]?.text ?? '' };
              } catch (err) {
                // Read by the person on the approval page, not by the assistant.
                if (err instanceof AccountUnavailableError) {
                  return { ok: false, detail: forPerson(err) };
                }
                return { ok: false, detail: this.fail(err, token).content[0]?.text ?? '' };
              }
            },
          });
          if (!decision.approved) {
            return this.fail(
              new WriteRefusedError(decision.reason ?? 'Write not confirmed.'),
              injectedToken,
            );
          }
          // The prompt can wait four minutes. Read the account again: the
          // write goes to the account the person approved it for, in the mode
          // it is in now, with a token that has not expired meanwhile.
          const now = await this.accounts.getAccessToken({ ownerId: ctx.ownerId, provider, alias });
          injectedToken = now.accessToken;
          const changed = changedSinceApproval(account, now, provider, alias);
          if (changed) return this.fail(new WriteRefusedError(changed), injectedToken);
        }
      }
      const result = await this.upstream.call({
        connectorId: resolved.def.id,
        tool: resolved.upstreamTool,
        args: resolved.upstreamArgs,
        upstream: resolved.def.upstream,
        accessToken: injectedToken,
      });
      return this.ok(result.content, result.isError, injectedToken);
    } catch (err) {
      return this.fail(err, injectedToken);
    }
  }

  /** Resolve a call to (provider, alias, forwardArgs, connector+tool). */
  private plan(
    name: string,
    args: Record<string, unknown>,
  ): {
    provider: string;
    alias: string;
    forwardArgs: Record<string, unknown>;
    resolved: Resolved;
  } {
    if (name === ROSTER_CALL) {
      // SECURITY: roster_call is an unbounded escape hatch — it forwards ANY
      // upstream tool, including destructive ones the curated set omits. Since
      // its safety cannot be judged from a tool name the model supplied, it is
      // ALWAYS treated as a write and always confirmed (see isMutating).
      const provider = requireString(args, 'provider');
      const alias = requireString(args, 'account');
      const requested = requireString(args, 'tool');
      const def = this.registry.get(provider);
      const inner = (args.args ?? {}) as Record<string, unknown>;
      // Accept EITHER the Roster-facing name or the raw upstream name, so a
      // model that guesses "linear_list_issues" still hits upstream "list_issues".
      // Unknown (long-tail) tools forward raw.
      const byName = def.tools.find((t) => t.name === requested) ?? null;
      if (!byName) refuseReshapedUpstream(def, requested);
      const spec = byName ?? def.tools.find((t) => upstreamToolName(t) === requested) ?? null;
      const upstreamTool = spec ? upstreamToolName(spec) : requested;
      return {
        provider,
        alias,
        forwardArgs: inner,
        resolved: {
          def,
          spec,
          upstreamTool,
          upstreamArgs: byName ? upstreamArguments(byName, inner) : inner,
        },
      };
    }

    const match = this.find(name);
    if (!match) throw new UnknownToolError(name);
    const { def, spec } = match;
    const alias = requireString(args, 'account');
    const forwardArgs = { ...args };
    delete forwardArgs.account;
    if (!isRead(spec)) {
      refuseUndeclared(spec, forwardArgs);
      refuseMissing(spec, forwardArgs);
    }
    return {
      provider: def.id,
      alias,
      forwardArgs,
      resolved: {
        def,
        spec,
        upstreamTool: upstreamToolName(spec),
        // Built here, before the account is looked up and before anyone is
        // asked: a call the connector refuses never reaches the prompt.
        upstreamArgs: upstreamArguments(spec, forwardArgs),
      },
    };
  }

  private find(name: string): { def: ConnectorDefinition; spec: ConnectorToolSpec } | null {
    for (const def of this.registry.list()) {
      const spec = def.tools.find((t) => t.name === name);
      if (spec) return { def, spec };
    }
    return null;
  }

  private ok(content: unknown, isError: boolean, injectedToken: string): ToolResult {
    return {
      content: [
        { type: 'text', text: this.scrub(JSON.stringify(content, null, 2), injectedToken) },
      ],
      isError,
    };
  }

  private fail(err: unknown, injectedToken = ''): ToolResult {
    const message =
      err instanceof AccountUnavailableError
        ? forAssistant(err)
        : err instanceof Error
          ? err.message
          : String(err);
    return { content: [{ type: 'text', text: this.scrub(message, injectedToken) }], isError: true };
  }

  /**
   * Strip the EXACT token we injected first — guarantees removal even for a
   * provider token shape the pattern scanner doesn't recognize (e.g. Linear) —
   * then run pattern-based redaction as defense-in-depth for any other secret.
   */
  private scrub(text: string, injectedToken: string): string {
    const stripped = injectedToken.length > 0 ? text.split(injectedToken).join('[REDACTED]') : text;
    return redactSecrets(stripped);
  }
}

/**
 * An unusable account, for the assistant that tried to use it: the only thing
 * it has to go on mid-task, so it names the tool that fixes it.
 */
export function forAssistant(err: AccountUnavailableError): string {
  const reconnect =
    `call ${CONNECT_TOOL} with provider "${err.provider}" and alias "${err.alias}", and ` +
    `give the user the link it returns. Once they approve, "${err.alias}" works again ` +
    `under the same name; it must be the same ${err.provider} account as before.`;
  return err.needsReconnect
    ? `${err.message} To fix it, ${reconnect}`
    : `${err.message} Try again in a minute. If it keeps failing, ${reconnect}`;
}

/** The same, for a person reading the outcome of a change they approved on a page. */
export function forPerson(err: AccountUnavailableError): string {
  return err.needsReconnect
    ? `${err.message} This change was not made. Ask your assistant to connect ` +
        `"${err.alias}" again, then to make the change again.`
    : `${err.message} This change was not made. Ask your assistant to try it again in a minute.`;
}

class UnknownToolError extends Error {
  constructor(name: string) {
    super(`Unknown tool: ${name}`);
    this.name = 'UnknownToolError';
  }
}

export class WriteRefusedError extends Error {
  constructor(reason: string) {
    super(`Write not performed. ${reason}`);
    this.name = 'WriteRefusedError';
  }
}

/**
 * Why a write to a read-only account did not happen, for the model.
 *
 * Tells it to go back to the person rather than to change the mode: turning
 * writes back on is the person's decision, and the tool that does it asks them.
 */
export function readOnlyReason(provider: string, alias: string): string {
  return (
    `"${alias}" (${provider}) is read-only in Roster, so nothing was changed. ` +
    'Reading still works. Ask the user whether they meant a different account. ' +
    'Only the user can turn writes back on for this one.'
  );
}

/**
 * Why a change approved for one account must not go ahead now, if it must not.
 *
 * Between the prompt (or the approval page) and the write, the person may
 * have made the account read-only, or renamed it and given its name to
 * another account. The write is bound to the account they saw, by its id, not
 * to whatever answers to its name later.
 */
function changedSinceApproval(
  approved: ResolvedAccount,
  now: ResolvedAccount,
  provider: string,
  alias: string,
): string | undefined {
  if (now.accountId !== approved.accountId) {
    return (
      `"${alias}" (${provider}) is no longer the account this change was approved for, ` +
      'so it was not made.'
    );
  }
  if (now.writeMode === 'read-only') {
    return (
      `"${alias}" (${provider}) was made read-only in Roster after this change was ` +
      'requested, so it was not made.'
    );
  }
  return undefined;
}

/**
 * Does this call need confirmation?
 *
 * `roster_call` always does. It forwards ANY upstream tool by name, including
 * destructive ones the curated set deliberately omits, so its safety cannot be
 * decided from the tool name the model supplied — treating it as a write is the
 * only assumption that fails safe.
 */
export function isMutating(name: string, spec: ConnectorToolSpec | null): boolean {
  if (name === ROSTER_CALL) return true;
  return !isRead(spec);
}

/**
 * Refuse `roster_call` straight to an upstream tool the connector only offers
 * reshaped (see `upstreamArgs`).
 *
 * A connector reshapes a tool because its raw arguments cannot be approved
 * safely: Cloudflare's `execute` takes a whole script, and the prompt shows the
 * first 120 characters of it, so a harmless first line could hide a delete.
 * Letting `roster_call` forward the raw form would reopen exactly that, so the
 * narrow tools are the only way in.
 */
function refuseReshapedUpstream(def: ConnectorDefinition, requested: string): void {
  const via = def.tools.filter((t) => t.upstreamArgs && upstreamToolName(t) === requested);
  if (via.length === 0) return;
  throw new Error(
    `"${requested}" cannot be called directly on ${def.displayName}: its arguments cannot ` +
      `be approved safely as they are. Use ${via.map((t) => t.name).join(' or ')} instead.`,
  );
}

/**
 * Refuse an argument a write tool does not declare.
 *
 * The person approves what the prompt shows, and a declared argument is one
 * whose meaning the tool states. An undeclared one the provider honours would
 * change the write behind that: Linear's `save_issue`, behind
 * `linear_create_issue`, UPDATES an existing issue when it is given an `id`.
 * Checked before the account is looked up, so nobody is asked about a call
 * that will not run. Reads are not approved, so they are left as they were.
 */
function refuseUndeclared(spec: ConnectorToolSpec, args: Record<string, unknown>): void {
  const declared = (spec.inputSchema as { properties?: Record<string, unknown> }).properties;
  if (!declared) return;
  const extra = Object.keys(args).filter((key) => !Object.hasOwn(declared, key));
  if (extra.length === 0) return;
  throw new Error(
    `${spec.name} does not take ${extra
      .slice(0, 5)
      .map((key) => `"${key.slice(0, 64)}"`)
      .join(', ')}. It takes ${Object.keys(declared).join(', ')}.`,
  );
}

/**
 * Refuse a write that leaves out an argument its tool requires.
 *
 * Nothing else checks the schema's `required` list, and for an upsert a missing
 * key changes what the call does: `linear_update_issue` without `id` would
 * reach Linear's `save_issue` as a CREATE, under a prompt that said update.
 * Missing means absent, null, or a string with nothing but spaces in it: a
 * provider may trim `"  "` to nothing and treat it as absent. Two exceptions
 * come from the argument's own schema, where the app has said the value means
 * something: `null` when the schema accepts null (Stacklist's personas take
 * `organizationId: null` for the personal account), and a blank string when
 * the schema also accepts a type other than string (a value that is a string
 * or a list, where `""` clears it). A plain string argument, such as an id,
 * stays strict. Checked with the undeclared arguments, before the account is
 * looked up and before anyone is asked.
 */
function refuseMissing(spec: ConnectorToolSpec, args: Record<string, unknown>): void {
  const schema = spec.inputSchema as { required?: unknown; properties?: unknown };
  if (!Array.isArray(schema.required)) return;
  const properties = (
    schema.properties && typeof schema.properties === 'object' ? schema.properties : {}
  ) as Record<string, unknown>;
  const missing = schema.required.filter(
    (key): key is string => typeof key === 'string' && isAbsent(args[key], properties[key]),
  );
  if (missing.length === 0) return;
  throw new Error(
    `${spec.name} needs ${missing.map((key) => `"${key}"`).join(', ')}. Nothing was changed.`,
  );
}

function isAbsent(value: unknown, property: unknown): boolean {
  if (value === undefined) return true;
  const types = schemaTypes(property);
  if (value === null) return !types.has('null');
  if (typeof value === 'string' && !value.trim()) {
    return ![...types].some((type) => type !== 'string' && type !== 'null');
  }
  return false;
}

/** The JSON types a property's schema accepts, from `type` and its `anyOf`/`oneOf` branches. */
function schemaTypes(property: unknown): Set<string> {
  const types = new Set<string>();
  if (!property || typeof property !== 'object') return types;
  const p = property as { type?: unknown; anyOf?: unknown; oneOf?: unknown };
  for (const t of Array.isArray(p.type) ? p.type : [p.type])
    if (typeof t === 'string') types.add(t);
  for (const branch of [p.anyOf, p.oneOf]) {
    if (Array.isArray(branch)) for (const b of branch) for (const t of schemaTypes(b)) types.add(t);
  }
  return types;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || v.length === 0) {
    throw new Error(`Missing required "${key}" argument`);
  }
  return v;
}

/**
 * The tool list a connector registry exposes: each curated tool, plus `roster_call`.
 *
 * Shared with `roster stdio`. The directory command has no account service and
 * must not grow a second copy of these definitions, or the two lists would
 * diverge the first time a connector added a tool.
 */
export function connectorToolDescriptors(registry: ConnectorRegistry): ToolDescriptor[] {
  const tools: ToolDescriptor[] = [];
  for (const def of registry.list()) {
    for (const spec of def.tools) {
      tools.push({
        name: spec.name,
        description: spec.description,
        inputSchema: withAccountParam(spec.inputSchema),
        annotations: connectorToolAnnotations(spec),
      });
    }
  }
  tools.push({
    name: ROSTER_CALL,
    description:
      'Escape hatch: call any tool on a connected account by name. Use for ' +
      'tools not in the curated set.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: 'Connector id, e.g. "linear".' },
        account: { type: 'string', description: 'Connected account alias to act as.' },
        tool: { type: 'string', description: 'Upstream tool name to invoke.' },
        args: { type: 'object', description: 'Arguments for the upstream tool.' },
      },
      required: ['provider', 'account', 'tool'],
    },
    // It can reach any upstream tool, deleting ones included, so it is
    // described the way it is gated: as the most dangerous thing it can do.
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  });
  return tools;
}

/** Add the required `account` alias param without mutating the connector's schema. */
function withAccountParam(schema: Record<string, unknown>): Record<string, unknown> {
  const base = schema as { properties?: Record<string, unknown>; required?: string[] };
  return {
    ...schema,
    type: 'object',
    properties: {
      account: {
        type: 'string',
        description: 'Which connected account (alias) to act as, e.g. "business".',
      },
      ...(base.properties ?? {}),
    },
    required: ['account', ...(base.required ?? [])],
  };
}

/**
 * ConnectorRouter — curated flat forwarding.
 *
 * Exposes each connector's curated tools under their Roster-facing names, each
 * augmented with a required `account` alias param, plus a `roster_call` escape
 * hatch for the long tail. On a call it:
 *   1. takes owner_id from the VERIFIED context — never from tool args;
 *   2. resolves the aliased account to a fresh token (owner-scoped);
 *   3. strips the Roster-only `account` param and forwards to the upstream;
 *   4. redacts the result before it can reach the model or logs.
 *
 * Every error is returned as an `isError` tool result with a safe, redacted
 * message rather than thrown — the model should see "account not found", not a
 * broken transport.
 */

import {
  upstreamToolName,
  type ConnectorDefinition,
  type ConnectorRegistry,
  type ConnectorToolSpec,
  type UpstreamCaller,
} from '@roster/connector-sdk';
import { AccountService } from '@roster/accounts';
import { redactSecrets } from '@roster/redaction';
import type { RosterContext } from './server';
import { DenyWriteConfirmer } from './write-gate';
import { RateLimitedError, type RateLimiter } from './rate-limit';

const ROSTER_CALL = 'roster_call';

export interface ToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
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
    const tools: ToolDescriptor[] = [];
    for (const def of this.registry.list()) {
      for (const spec of def.tools) {
        tools.push({
          name: spec.name,
          description: spec.description,
          inputSchema: withAccountParam(spec.inputSchema),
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
    });
    return tools;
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
        const confirmer = ctx.confirmWrite ?? new DenyWriteConfirmer();
        const decision = await confirmer.confirm({
          provider,
          alias,
          accountEmail: account.accountEmail,
          tool: name,
          args: forwardArgs,
        });
        if (!decision.approved) {
          return this.fail(
            new WriteRefusedError(decision.reason ?? 'Write not confirmed.'),
            injectedToken,
          );
        }
      }
      const result = await this.upstream.call({
        connectorId: resolved.def.id,
        tool: resolved.upstreamTool,
        args: forwardArgs,
        upstream: resolved.def.upstream,
        accessToken: account.accessToken,
      });
      return this.ok(result.content, result.isError, account.accessToken);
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
      const spec =
        def.tools.find((t) => t.name === requested) ??
        def.tools.find((t) => upstreamToolName(t) === requested) ??
        null;
      const upstreamTool = spec ? upstreamToolName(spec) : requested;
      return {
        provider,
        alias,
        forwardArgs: inner,
        resolved: { def, spec, upstreamTool },
      };
    }

    const match = this.find(name);
    if (!match) throw new UnknownToolError(name);
    const { def, spec } = match;
    const alias = requireString(args, 'account');
    const forwardArgs = { ...args };
    delete forwardArgs.account;
    return {
      provider: def.id,
      alias,
      forwardArgs,
      resolved: { def, spec, upstreamTool: upstreamToolName(spec) },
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
    const message = err instanceof Error ? err.message : String(err);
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
 * Does this call need confirmation?
 *
 * `roster_call` always does. It forwards ANY upstream tool by name, including
 * destructive ones the curated set deliberately omits, so its safety cannot be
 * decided from the tool name the model supplied — treating it as a write is the
 * only assumption that fails safe.
 */
export function isMutating(name: string, spec: ConnectorToolSpec | null): boolean {
  if (name === ROSTER_CALL) return true;
  return spec?.mutates === true;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || v.length === 0) {
    throw new Error(`Missing required "${key}" argument`);
  }
  return v;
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

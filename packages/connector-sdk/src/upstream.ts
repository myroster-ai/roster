/**
 * Upstream forwarding contract. Roster is a pure proxy: it injects the resolved
 * access token and forwards a curated tool call to the existing provider tooling
 * (an HTTP MCP server or a thin adapter), never reimplementing the provider.
 *
 * `accessToken` is a live secret. Implementations MUST NOT log it, echo it, or
 * forward raw upstream error bodies (which may reflect it) — surface only
 * redacted content.
 */

import type { UpstreamSpec } from './index';

export interface ForwardRequest {
  connectorId: string;
  /** The UPSTREAM tool name (already resolved from any Roster-facing alias). */
  tool: string;
  /** Args with the Roster-only `account` param already stripped. */
  args: Record<string, unknown>;
  upstream: UpstreamSpec;
  /** Injected per-call; never persisted, logged, or returned to the model. */
  accessToken: string;
}

export interface ForwardResult {
  /** Structured tool result to hand back to the model (already redacted). */
  content: unknown;
  /** True when the upstream reported a tool-level error. */
  isError: boolean;
}

export interface UpstreamCaller {
  call(req: ForwardRequest): Promise<ForwardResult>;
}

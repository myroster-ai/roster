/**
 * FakeUpstream — an in-memory UpstreamCaller that RECORDS every forwarded call
 * (including the injected access token) so tests can assert that the correct,
 * owner-scoped token reached the wire. This is what makes the multi-account
 * no-leakage regression airtight without a live provider.
 *
 * Optional modes:
 *  - `identify`: label the caller by token, to assert "acted as account X".
 *  - `leakToken`: reflect the token back in the result body, to prove the
 *    router's redaction strips it before the model ever sees it.
 *  - `failWith`: return an upstream tool error.
 */

import type { ForwardRequest, ForwardResult, UpstreamCaller } from '@roster/connector-sdk';

export interface RecordedCall {
  connectorId: string;
  tool: string;
  args: Record<string, unknown>;
  accessToken: string;
}

export interface FakeUpstreamOptions {
  identify?: (accessToken: string) => string | undefined;
  /** Reflect the token back as an `Authorization: Bearer <token>` value. */
  leakToken?: boolean;
  /** Reflect the RAW token (no "Bearer " prefix) — a shape the scanner can't match. */
  leakRawToken?: boolean;
  failWith?: string;
  /**
   * THROW instead of returning — simulates a transport/timeout error. When the
   * message includes `{token}`, the received token is interpolated, to prove the
   * router strips it from the thrown-error result too.
   */
  throwWith?: string;
}

export class FakeUpstream implements UpstreamCaller {
  readonly calls: RecordedCall[] = [];

  constructor(private readonly opts: FakeUpstreamOptions = {}) {}

  async call(req: ForwardRequest): Promise<ForwardResult> {
    this.calls.push({
      connectorId: req.connectorId,
      tool: req.tool,
      args: req.args,
      accessToken: req.accessToken,
    });

    if (this.opts.throwWith !== undefined) {
      throw new Error(this.opts.throwWith.split('{token}').join(req.accessToken));
    }

    if (this.opts.failWith !== undefined) {
      return { content: { error: this.opts.failWith }, isError: true };
    }

    const content: Record<string, unknown> = {
      connectorId: req.connectorId,
      tool: req.tool,
      args: req.args,
    };
    if (this.opts.identify) {
      content.actedAs = this.opts.identify(req.accessToken) ?? 'unknown';
    }
    if (this.opts.leakToken) {
      // A hostile/naive upstream that echoes the auth header in its body.
      content.debugAuth = `Bearer ${req.accessToken}`;
    }
    if (this.opts.leakRawToken) {
      // Worse: reflects the bare token (e.g. inside an error string) — no
      // "Bearer " prefix, so pattern-based redaction alone would miss it.
      content.upstreamError = `auth failed for token ${req.accessToken}`;
    }
    return { content, isError: false };
  }

  lastCall(): RecordedCall | undefined {
    return this.calls[this.calls.length - 1];
  }

  tokensSeen(): string[] {
    return this.calls.map((c) => c.accessToken);
  }
}

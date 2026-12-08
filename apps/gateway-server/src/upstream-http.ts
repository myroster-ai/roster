/**
 * HTTP upstream caller — forwards a curated tool call to a remote MCP server
 * over Streamable HTTP, injecting the resolved account token as a bearer header.
 * This is the preferred, subprocess-free path; Linear's official
 * remote MCP is reached exactly this way.
 *
 * Every call is bounded in time and in size (ROSTER-10). One gateway process
 * serves everybody, so a provider that answers slowly or without end must not
 * be able to hold its memory or CPU: the answer is counted as it arrives and
 * the call fails once it passes the limit, before the whole of it is read.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { ForwardRequest, ForwardResult, UpstreamCaller } from '@roster/connector-sdk';
import { VERSION } from './version.js';

/**
 * How long the handshake, and then the call, may each take. The whole call,
 * whatever it is waiting on, ends at twice this.
 */
const UPSTREAM_TIMEOUT_MS = 60_000;

/**
 * The largest answer read from a provider. Far above any page or list an
 * assistant can use, and small enough that a few at once cannot exhaust the
 * process. Gmail's adapter, which reads Google's API itself, has its own limits.
 */
const MAX_UPSTREAM_RESPONSE_BYTES = 10 * 1024 * 1024;

/**
 * Said after a call that ended without an answer. The call may have been a
 * change that the provider made before the answer was lost, so asking again
 * blindly could make it twice.
 */
const CHECK_BEFORE_RETRY = (provider: string) =>
  `If this was a change, check in ${provider} whether it was made before asking for it again.`;

export class UpstreamTimeoutError extends Error {
  constructor(provider: string, ms: number) {
    super(
      `${provider} did not answer within ${Math.round(ms / 1000)} seconds. ` +
        CHECK_BEFORE_RETRY(provider),
    );
    this.name = 'UpstreamTimeoutError';
  }
}

export class UpstreamTooLargeError extends Error {
  constructor(provider: string, maxBytes: number) {
    super(
      `${provider}'s answer was larger than ${formatBytes(maxBytes)}, so Roster stopped ` +
        `reading it. To read something, ask for less: a narrower search, fewer results, or ` +
        `one page at a time. ` +
        CHECK_BEFORE_RETRY(provider),
    );
    this.name = 'UpstreamTooLargeError';
  }
}

function formatBytes(n: number): string {
  return n >= 1024 * 1024 ? `${n / (1024 * 1024)} MB` : `${n} bytes`;
}

/** Statuses a Response cannot be built with a body for (Fetch standard). */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/**
 * A fetch whose response bodies stop once they add up to `maxBytes`. The
 * budget is shared by every response this fetch returns, so build one per call:
 * a provider that closes and reopens a stream cannot get a fresh budget each
 * time. Past it the body errors, which cancels the rest of the download, and
 * `onOverflow` is told at once: a streamed (SSE) answer's read error does not
 * always reach the caller, which would otherwise wait out the whole timeout.
 *
 * Every status is counted, redirects included: the MCP client reads the body
 * of a redirect it does not follow. The status and headers are kept, so it can
 * still judge the redirect, and the statuses that never have a body are
 * passed through as they are.
 */
export function capResponseBytes(
  base: FetchLike,
  maxBytes: number,
  onOverflow: () => Error,
): FetchLike {
  let seen = 0;
  return async (url, init) => {
    const res = await base(url, init);
    if (!res.body || NULL_BODY_STATUSES.has(res.status)) return res;
    const counted = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          if (seen > maxBytes) {
            controller.error(onOverflow());
            return;
          }
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(counted, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  };
}

export interface HttpUpstreamLimits {
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export class HttpUpstreamCaller implements UpstreamCaller {
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(limits: HttpUpstreamLimits = {}) {
    this.timeoutMs = limits.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
    this.maxResponseBytes = limits.maxResponseBytes ?? MAX_UPSTREAM_RESPONSE_BYTES;
  }

  async call(req: ForwardRequest): Promise<ForwardResult> {
    if (req.upstream.kind !== 'http') {
      throw new Error(`HttpUpstreamCaller cannot handle upstream kind "${req.upstream.kind}"`);
    }
    // Rejected the moment an answer passes the size limit, or the whole call
    // passes its deadline, and raced against each step so the caller hears it
    // then. The SDK times out each request, but not every message it sends:
    // the handshake's closing notification has no timeout of its own, and a
    // streamed (SSE) answer's read error does not always reach the caller.
    // Marked handled: it can also reject after the race is settled.
    let stop!: (err: Error) => void;
    const stopped = new Promise<never>((_, reject) => {
      stop = reject;
    });
    stopped.catch(() => undefined);
    const deadlineMs = 2 * this.timeoutMs; // the handshake, then the call
    const deadline = setTimeout(
      () => stop(new UpstreamTimeoutError(req.connectorId, deadlineMs)),
      deadlineMs,
    );
    const fetchCapped = capResponseBytes(fetch, this.maxResponseBytes, () => {
      const err = new UpstreamTooLargeError(req.connectorId, this.maxResponseBytes);
      stop(err);
      return err;
    });

    const transport = new StreamableHTTPClientTransport(new URL(req.upstream.url), {
      requestInit: { headers: { Authorization: `Bearer ${req.accessToken}` } },
      fetch: fetchCapped,
      // A call is one request and one answer, so a dropped stream is never
      // resumed. The SDK would otherwise reopen one a provider closes, at the
      // pace the provider asks, for as long as the call waits.
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 1_000,
        maxReconnectionDelay: 1_000,
        reconnectionDelayGrowFactor: 1,
      },
    });
    const client = new Client({ name: 'roster', version: VERSION });
    const options = { timeout: this.timeoutMs };
    try {
      // A fresh MCP session per call, so every call pays a full handshake.
      // Holding warm upstream sessions per (owner, provider, account) would save
      // it; not done yet.
      await Promise.race([client.connect(transport, options), stopped]);
      const res = (await Promise.race([
        client.callTool({ name: req.tool, arguments: req.args }, undefined, options),
        stopped,
      ])) as { content?: unknown; isError?: boolean };
      return { content: res.content ?? res, isError: res.isError === true };
    } catch (err) {
      // The SDK's own per-request timeout, the common case, reads the same as
      // the deadline: one message, with the same advice about changes.
      if (err instanceof McpError && err.code === ErrorCode.RequestTimeout) {
        throw new UpstreamTimeoutError(req.connectorId, this.timeoutMs);
      }
      throw err;
    } finally {
      clearTimeout(deadline);
      // Aborts whatever is still in flight, a stalled request included.
      await client.close().catch(() => undefined);
    }
  }
}

/**
 * Sends each call where its connector says: an MCP server over HTTP, or the
 * adapter the connector carries for the provider's own API.
 */
export class UpstreamDispatcher implements UpstreamCaller {
  constructor(private readonly http: UpstreamCaller = new HttpUpstreamCaller()) {}

  call(req: ForwardRequest): Promise<ForwardResult> {
    return req.upstream.kind === 'adapter' ? req.upstream.adapter.call(req) : this.http.call(req);
  }
}

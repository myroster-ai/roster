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
import type { ForwardRequest, ForwardResult, UpstreamCaller } from '@roster/connector-sdk';
import { VERSION } from './version.js';

/** How long the handshake, and then the call, may each take. */
export const UPSTREAM_TIMEOUT_MS = 60_000;

/**
 * The largest answer read from a provider. Far above any page or list an
 * assistant can use, and small enough that a few at once cannot exhaust the
 * process. Gmail's adapter, which reads Google's API itself, has its own limits.
 */
export const MAX_UPSTREAM_RESPONSE_BYTES = 10 * 1024 * 1024;

export class UpstreamTooLargeError extends Error {
  constructor(provider: string, maxBytes: number) {
    super(
      `${provider}'s answer was larger than ${formatBytes(maxBytes)}, so Roster stopped ` +
        `reading it. Ask for less: a narrower search, fewer results, or one page at a time.`,
    );
    this.name = 'UpstreamTooLargeError';
  }
}

function formatBytes(n: number): string {
  return n >= 1024 * 1024 ? `${n / (1024 * 1024)} MB` : `${n} bytes`;
}

/**
 * A fetch whose response bodies stop at `maxBytes`. Past it the body errors,
 * which cancels the rest of the download, and `onOverflow` is told at once:
 * a streamed (SSE) answer's read error does not always reach the caller, which
 * would otherwise wait out the whole timeout.
 *
 * Redirect responses are passed through as they are: the MCP client reads
 * their status and Location to decide whether to follow them.
 */
export function capResponseBytes(
  base: FetchLike,
  maxBytes: number,
  onOverflow: () => Error,
): FetchLike {
  return async (url, init) => {
    const res = await base(url, init);
    if (!res.body || (res.status >= 300 && res.status < 400)) return res;
    let seen = 0;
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

  constructor(
    limits: HttpUpstreamLimits = {},
    private readonly baseFetch: FetchLike = fetch,
  ) {
    this.timeoutMs = limits.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
    this.maxResponseBytes = limits.maxResponseBytes ?? MAX_UPSTREAM_RESPONSE_BYTES;
  }

  async call(req: ForwardRequest): Promise<ForwardResult> {
    if (req.upstream.kind !== 'http') {
      throw new Error(`HttpUpstreamCaller cannot handle upstream kind "${req.upstream.kind}"`);
    }
    // Rejected the moment an answer passes the limit, and raced against the
    // call so the caller hears it then. Marked handled: an overflow can also
    // come after the race is settled (a late SSE event), with nobody waiting.
    let overflowed!: (err: Error) => void;
    const tooLarge = new Promise<never>((_, reject) => {
      overflowed = reject;
    });
    tooLarge.catch(() => undefined);
    const fetchCapped = capResponseBytes(this.baseFetch, this.maxResponseBytes, () => {
      const err = new UpstreamTooLargeError(req.connectorId, this.maxResponseBytes);
      overflowed(err);
      return err;
    });

    const transport = new StreamableHTTPClientTransport(new URL(req.upstream.url), {
      requestInit: { headers: { Authorization: `Bearer ${req.accessToken}` } },
      fetch: fetchCapped,
    });
    const client = new Client({ name: 'roster', version: VERSION });
    const options = { timeout: this.timeoutMs };
    try {
      // A fresh MCP session per call, so every call pays a full handshake.
      // Holding warm upstream sessions per (owner, provider, account) would save
      // it; not done yet.
      await Promise.race([client.connect(transport, options), tooLarge]);
      const res = (await Promise.race([
        client.callTool({ name: req.tool, arguments: req.args }, undefined, options),
        tooLarge,
      ])) as { content?: unknown; isError?: boolean };
      return { content: res.content ?? res, isError: res.isError === true };
    } finally {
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

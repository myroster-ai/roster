/**
 * HTTP upstream caller — forwards a curated tool call to a remote MCP server
 * over Streamable HTTP, injecting the resolved account token as a bearer header.
 * This is the preferred, subprocess-free path; Linear's official
 * remote MCP is reached exactly this way.
 *
 * Not exercised by unit tests (it needs a live upstream); the router is proven
 * against the in-memory FakeUpstream. Kept thin on purpose.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ForwardRequest, ForwardResult, UpstreamCaller } from '@roster/connector-sdk';
import { VERSION } from './version.js';

export class HttpUpstreamCaller implements UpstreamCaller {
  async call(req: ForwardRequest): Promise<ForwardResult> {
    if (req.upstream.kind !== 'http') {
      throw new Error(`HttpUpstreamCaller cannot handle upstream kind "${req.upstream.kind}"`);
    }
    const transport = new StreamableHTTPClientTransport(new URL(req.upstream.url), {
      requestInit: { headers: { Authorization: `Bearer ${req.accessToken}` } },
    });
    const client = new Client({ name: 'roster', version: VERSION });
    try {
      // A fresh MCP session per call, so every call pays a full handshake.
      // Holding warm upstream sessions per (owner, provider, account) would save
      // it; not done yet.
      await client.connect(transport);
      const res = (await client.callTool({ name: req.tool, arguments: req.args })) as {
        content?: unknown;
        isError?: boolean;
      };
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

/**
 * The HTTP upstream caller against a real MCP server on 127.0.0.1, answering
 * both ways the protocol allows: one JSON body, and a stream of SSE events.
 * Proves the time and size limits of ROSTER-10 hold in each.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { HttpUpstreamCaller, UpstreamTooLargeError } from '../src/upstream-http';

const LIMIT = 20_000;
const TOKEN = 'upstream-test-token';

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
});

/** A stateless MCP server with three tools; records the Authorization header. */
async function serve(jsonResponse: boolean): Promise<{ url: string; auth: string[] }> {
  const auth: string[] = [];
  server = createServer(async (req, res) => {
    auth.push(String(req.headers.authorization));
    const mcp = new McpServer({ name: 'fake-provider', version: '0.0.0' });
    const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
    mcp.registerTool('small', { description: 'A short answer.' }, async () => text('ok'));
    mcp.registerTool('big', { description: 'An answer over the limit.' }, async () =>
      text('x'.repeat(LIMIT * 3)),
    );
    mcp.registerTool('slow', { description: 'An answer that takes 3 s.' }, async () => {
      await new Promise((r) => setTimeout(r, 3_000));
      return text('late');
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: jsonResponse,
    });
    res.on('close', () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
  const { port } = server!.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/mcp`, auth };
}

function call(url: string, tool: string, caller: HttpUpstreamCaller) {
  return caller.call({
    connectorId: 'fake',
    tool,
    args: {},
    upstream: { kind: 'http', url },
    accessToken: TOKEN,
  });
}

describe.each([
  ['one JSON body', true],
  ['a stream of SSE events', false],
])('an upstream answering with %s', (_, json) => {
  it('passes an answer under the limit, sent with the account token', async () => {
    const { url, auth } = await serve(json);
    const result = await call(url, 'small', new HttpUpstreamCaller({ maxResponseBytes: LIMIT }));
    expect(result).toEqual({ content: [{ type: 'text', text: 'ok' }], isError: false });
    expect(auth.length).toBeGreaterThan(0);
    expect(new Set(auth)).toEqual(new Set([`Bearer ${TOKEN}`]));
  });

  it('stops reading an answer past the limit, at once, and says why', async () => {
    const { url } = await serve(json);
    // A long timeout: the call must fail on the size, not wait for the clock.
    const caller = new HttpUpstreamCaller({ maxResponseBytes: LIMIT, timeoutMs: 20_000 });
    const started = Date.now();
    const failed = await call(url, 'big', caller).catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(UpstreamTooLargeError);
    expect((failed as Error).message).toMatch(/larger than 20000 bytes.*Ask for less/);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('gives up on a call that takes longer than the timeout', async () => {
    const { url } = await serve(json);
    const caller = new HttpUpstreamCaller({ maxResponseBytes: LIMIT, timeoutMs: 300 });
    await expect(call(url, 'slow', caller)).rejects.toThrow(/timed out/i);
  });
});

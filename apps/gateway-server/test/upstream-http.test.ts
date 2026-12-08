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
import {
  capResponseBytes,
  HttpUpstreamCaller,
  UpstreamTimeoutError,
  UpstreamTooLargeError,
} from '../src/upstream-http';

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
    // If the caller waited for the clock, this test would run past its own
    // timeout first.
    const failed = await call(url, 'big', caller).catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(UpstreamTooLargeError);
    expect((failed as Error).message).toMatch(
      /larger than 20000 bytes.*ask for less.*If this was a change, check in fake/,
    );
  });

  it('gives up on a call that takes longer than the timeout', async () => {
    const { url } = await serve(json);
    const caller = new HttpUpstreamCaller({ maxResponseBytes: LIMIT, timeoutMs: 300 });
    // The SDK's own request timeout, worded as the deadline is, with the advice
    // for a change that may have been made.
    const failed = await call(url, 'slow', caller).catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(UpstreamTimeoutError);
    expect((failed as Error).message).toMatch(
      /fake did not answer within 0 seconds\. If this was a change, check in fake/,
    );
  });
});

describe('capResponseBytes', () => {
  const body = (n: number) => new Uint8Array(n).fill(120);
  const read = (res: Response) => res.arrayBuffer().then((b) => b.byteLength);

  it('passes a body of exactly the limit, and refuses one byte more', async () => {
    let overflowed = 0;
    const capped = (n: number) =>
      capResponseBytes(
        async () => new Response(body(n)),
        100,
        () => {
          overflowed += 1;
          return new Error('too large');
        },
      );
    expect(await read(await capped(100)('https://x.example'))).toBe(100);
    expect(overflowed).toBe(0);
    await expect(read(await capped(101)('https://x.example'))).rejects.toThrow('too large');
    expect(overflowed).toBe(1);
  });

  it('shares one budget across every response of a call', async () => {
    const capped = capResponseBytes(
      async () => new Response(body(60)),
      100,
      () => new Error('too large'),
    );
    expect(await read(await capped('https://x.example'))).toBe(60);
    // A second answer in the same call does not start from zero.
    await expect(read(await capped('https://x.example'))).rejects.toThrow('too large');
  });

  it('counts a redirect’s body too, keeping the status and Location the client judges', async () => {
    // The MCP client reads the body of a redirect it does not follow.
    const redirect = new Response(body(500), {
      status: 302,
      headers: { location: 'https://elsewhere.example/mcp' },
    });
    const res = await capResponseBytes(
      async () => redirect,
      100,
      () => new Error('too large'),
    )('https://x.example');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://elsewhere.example/mcp');
    await expect(read(res)).rejects.toThrow('too large');
  });
});

describe('an upstream that stalls between requests', () => {
  it('ends the whole call at its deadline, even where no request timeout applies', async () => {
    // Answers initialize, then never answers the notification that ends the
    // handshake: the SDK sends that one with no timeout of its own.
    server = createServer((req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const msg = JSON.parse(raw) as { id?: number; method: string };
        if (msg.method !== 'initialize') return; // hang
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'stalling', version: '0.0.0' },
            },
          }),
        );
      });
    });
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/mcp`;
    // Long enough that initialize, answered at once, is never what times out
    // on a busy machine; the stall after it ends at the 2-second deadline.
    const caller = new HttpUpstreamCaller({ maxResponseBytes: LIMIT, timeoutMs: 1_000 });
    const failed = await call(url, 'small', caller).catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(UpstreamTimeoutError);
    expect((failed as Error).message).toMatch(/fake did not answer within 2 seconds/);
    server!.closeAllConnections();
  });
});

describe('an upstream that keeps reopening its event stream', () => {
  it('is not reconnected: one stream per call, however often it closes', async () => {
    // Answers the handshake, never answers the call, and on every GET sends
    // `retry: 0` with some data and closes, asking to be reopened at once.
    let streams = 0;
    server = createServer((req, res) => {
      if (req.method === 'GET') {
        streams += 1;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`retry: 0\n: ${'x'.repeat(1_000)}\n\n`);
        return;
      }
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const msg = JSON.parse(raw) as { id?: number; method: string };
        if (msg.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: '2025-06-18',
                capabilities: { tools: {} },
                serverInfo: { name: 'reopening', version: '0.0.0' },
              },
            }),
          );
        } else if (msg.id === undefined) {
          res.writeHead(202).end(); // a notification
        } // tools/call: never answered
      });
    });
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/mcp`;
    const caller = new HttpUpstreamCaller({ maxResponseBytes: LIMIT, timeoutMs: 1_000 });
    await expect(call(url, 'small', caller)).rejects.toBeInstanceOf(UpstreamTimeoutError);
    expect(streams).toBeLessThanOrEqual(1);
    server!.closeAllConnections();
  });
});

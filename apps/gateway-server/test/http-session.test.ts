/**
 * HTTP-level tests: a real MCP client, over a real socket, against the real app.
 *
 * These exist because of a specific failure. The write gate shipped with 173
 * passing tests and refused EVERY write in practice, telling users their client
 * did not support elicitation — while the client (Claude Code, protocol
 * 2025-11-25) advertised `elicitation: {}` in its handshake. Nothing was wrong
 * with the gate or the client: the server built a NEW MCP `Server` per HTTP
 * request, and the SDK records client capabilities only while handling
 * `initialize`, so the instance handling `tools/call` had never seen one.
 *
 * Every in-memory test passed because a single long-lived server pair does have
 * capabilities. The defect lived in the transport, so only a test that speaks
 * HTTP can see it. That is what this file is for.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server as HttpServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ConnectorRouter } from '../src/connector-router';
import { createApp } from '../src/http';
import { DevOwnerResolver } from '../src/auth';
import { makeHarness } from './harness';

const OWNER = '00000000-0000-4000-8000-0000000000aa';
const OTHER_OWNER = '00000000-0000-4000-8000-0000000000bb';

let http: HttpServer;
let baseUrl: string;
const upstreamCalls: string[] = [];

beforeAll(async () => {
  const { connect, accounts, registry } = makeHarness();
  await connect.connect({
    ownerId: OWNER,
    provider: 'linear',
    alias: 'business',
    token: {
      providerAccountId: 'u_1',
      accountEmail: 'someone@example.com',
      scopes: ['read', 'write'],
      accessToken: 'the-business-access-token',
      accessExpiresAt: null,
    },
  });

  const router = new ConnectorRouter(registry, accounts, {
    call: async ({ tool }) => {
      upstreamCalls.push(tool);
      return { content: { ok: true, tool }, isError: false };
    },
  });

  const { app } = createApp({
    resolver: new DevOwnerResolver({ allowDevOwner: true }),
    deps: { router, accounts },
  });

  await new Promise<void>((done) => {
    http = app.listen(0, '127.0.0.1', done);
  });
  const { port } = http.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}/mcp`;
});

afterAll(async () => {
  // A test that fails before it closes its client leaves a stream open, and
  // `close` waits for every connection. Drop them, so one failure is reported
  // as one failure and not also as a teardown that timed out.
  http.closeAllConnections();
  await new Promise<void>((done) => http.close(() => done()));
});

/**
 * Refuses the client's listening stream, the way a server without one does.
 *
 * After the handshake the client opens a GET stream for anything the server
 * wants to send unprompted. A 405 tells it there is none, and it carries on
 * with requests and their responses only.
 */
const withoutListeningStream: typeof fetch = async (input, init) =>
  init?.method === 'GET' ? new Response(null, { status: 405 }) : fetch(input, init);

/** A client that answers elicitation the way a human would. */
async function connect(
  owner: string,
  answer?: (message: string) => { action: string; content?: Record<string, unknown> },
  opts: { listeningStream?: boolean } = {},
): Promise<{ client: Client; prompts: string[] }> {
  const prompts: string[] = [];
  const client = new Client(
    { name: 'http-test-client', version: '0.0.0' },
    { capabilities: answer ? { elicitation: {} } : {} },
  );
  if (answer) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      prompts.push(req.params.message);
      return answer(req.params.message);
    });
  }
  const transport = new StreamableHTTPClientTransport(new URL(baseUrl), {
    requestInit: { headers: { 'x-roster-owner': owner } },
    ...(opts.listeningStream === false ? { fetch: withoutListeningStream } : {}),
  });
  await client.connect(transport);
  return { client, prompts };
}

function textOf(res: unknown): string {
  const content = (res as { content?: unknown }).content;
  return ((content ?? []) as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n');
}

describe('write gate over HTTP', () => {
  it('reaches the human and performs the write when approved', async () => {
    const { client, prompts } = await connect(OWNER, () => ({
      action: 'accept',
      content: { approve: true },
    }));
    const before = upstreamCalls.length;
    const res = await client.callTool({
      name: 'linear_create_issue',
      arguments: { account: 'business', team: 'T', title: 'hello' },
    });

    // The regression: this used to be an isError telling the caller their
    // client could not elicit, with prompts.length === 0.
    expect(prompts).toHaveLength(1);
    expect(res.isError).toBe(false);
    expect(upstreamCalls.length).toBe(before + 1);
    await client.close();
  });

  it('names the account being written to, not just the tool', async () => {
    const { client, prompts } = await connect(OWNER, () => ({
      action: 'accept',
      content: { approve: true },
    }));
    await client.callTool({
      name: 'linear_create_issue',
      arguments: { account: 'business', team: 'T', title: 'hello' },
    });
    // Alias AND email: "did the right thing in the wrong workspace" is the
    // failure this gate exists to prevent, so the account must be legible.
    expect(prompts[0]).toContain('business');
    expect(prompts[0]).toContain('someone@example.com');
    await client.close();
  });

  it('refuses and never calls upstream when declined', async () => {
    const { client, prompts } = await connect(OWNER, () => ({ action: 'decline' }));
    const before = upstreamCalls.length;
    const res = await client.callTool({
      name: 'linear_create_issue',
      arguments: { account: 'business', team: 'T', title: 'nope' },
    });
    expect(prompts).toHaveLength(1);
    expect(res.isError).toBe(true);
    expect(upstreamCalls.length).toBe(before);
    await client.close();
  });

  it('approves on accept, whatever stray content the client sends', async () => {
    // This asserted the OPPOSITE until the gate met a real client. It used to
    // request a REQUIRED boolean as well as the accept/decline action and read
    // both, so accept + {approve:false} was a refusal. Claude Code renders a
    // boolean as a checkbox, `required` blocks Accept until it is toggled, and
    // pressing Accept did nothing but report "This field is required" — the
    // write gate looked broken, which is how a safety feature gets turned off.
    //
    // The gate now requests no fields, so `action` is the whole answer and any
    // content is stray. Asserted with hostile leftover content to make the
    // change of meaning deliberate rather than incidental: a client cannot veto
    // its own user's Accept. The fail-closed property is unchanged and lives in
    // the action check the neighbouring tests exercise.
    const { client } = await connect(OWNER, () => ({
      action: 'accept',
      content: { approve: false },
    }));
    const before = upstreamCalls.length;
    const res = await client.callTool({
      name: 'linear_create_issue',
      arguments: { account: 'business', team: 'T', title: 'yes' },
    });
    expect(res.isError).toBeFalsy();
    expect(upstreamCalls.length).toBe(before + 1);
    await client.close();
  });

  it('refuses writes from a client that cannot elicit', async () => {
    const { client } = await connect(OWNER); // no elicitation capability
    const before = upstreamCalls.length;
    const res = await client.callTool({
      name: 'linear_create_issue',
      arguments: { account: 'business', team: 'T', title: 'nope' },
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/confirmation prompt/i);
    expect(upstreamCalls.length).toBe(before);
    await client.close();
  });

  it('does not prompt for reads', async () => {
    const { client, prompts } = await connect(OWNER, () => ({
      action: 'accept',
      content: { approve: true },
    }));
    const res = await client.callTool({
      name: 'linear_list_issues',
      arguments: { account: 'business' },
    });
    expect(prompts).toHaveLength(0);
    expect(res.isError).toBe(false);
    await client.close();
  });

  it('gates roster_call even when the forwarded tool looks read-only', async () => {
    const { client, prompts } = await connect(OWNER, () => ({ action: 'decline' }));
    const res = await client.callTool({
      name: 'roster_call',
      arguments: { provider: 'linear', account: 'business', tool: 'list_teams', args: {} },
    });
    expect(prompts).toHaveLength(1);
    expect(res.isError).toBe(true);
    await client.close();
  });
});

/**
 * The prompt has to arrive on the response to the tool call that needs it.
 *
 * It used to go out on the client's listening stream. A client opens that
 * stream in the background after the handshake and does not wait for it, and
 * the protocol lets a client not open one at all. A prompt sent while the
 * stream is not there is dropped without an error: nobody is asked, and the
 * write hangs until the request times out. Refused in the end, so nothing
 * unsafe happened, but the gate looked dead.
 *
 * It showed up as a test above failing on Node 26 and passing on Node 22,
 * which was only the order two concurrent requests happened to land in. These
 * tests take the stream away altogether, so they do not depend on timing.
 */
describe('write gate for a client with no listening stream', () => {
  it('still asks, and performs a connector write when approved', async () => {
    const { client, prompts } = await connect(OWNER, () => ({ action: 'accept' }), {
      listeningStream: false,
    });
    const before = upstreamCalls.length;
    const res = await client.callTool({
      name: 'linear_create_issue',
      arguments: { account: 'business', team: 'T', title: 'hello' },
    });
    expect(prompts).toHaveLength(1);
    expect(res.isError).toBe(false);
    expect(upstreamCalls.length).toBe(before + 1);
    await client.close();
  });

  it('still asks before a management tool', async () => {
    // roster_call is gated by the server itself, not by the connector router:
    // a second route to the same prompt, so it is checked separately.
    const { client, prompts } = await connect(OWNER, () => ({ action: 'decline' }), {
      listeningStream: false,
    });
    const before = upstreamCalls.length;
    const res = await client.callTool({
      name: 'roster_call',
      arguments: { provider: 'linear', account: 'business', tool: 'list_teams', args: {} },
    });
    expect(prompts).toHaveLength(1);
    expect(res.isError).toBe(true);
    expect(upstreamCalls.length).toBe(before);
    await client.close();
  });
});

describe('session handling', () => {
  it('rejects a non-initialize request that carries no session', async () => {
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-roster-owner': OWNER,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error?: string }).error).toBe('missing_session');
  });

  it('refuses to let another owner drive an established session', async () => {
    const { client } = await connect(OWNER, () => ({
      action: 'accept',
      content: { approve: true },
    }));
    // Reach into the transport for the id the server issued — a session id is a
    // routing key, and this asserts it is not usable as a credential.
    const sessionId = (client.transport as { sessionId?: string }).sessionId;
    expect(sessionId).toBeTruthy();

    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId as string,
        'x-roster-owner': OTHER_OWNER,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(403);
    await client.close();
  });

  it('rejects an unknown session id', async () => {
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': 'not-a-real-session',
        'x-roster-owner': OWNER,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(404);
  });

  it('requires authentication before any session handling', async () => {
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(401);
  });
});

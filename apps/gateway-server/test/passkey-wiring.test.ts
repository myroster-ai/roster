/**
 * Passkey approval through the app as it is assembled: createApp, a real
 * HTTP listener, a token-authenticated MCP session from a client that CAN
 * show the prompt, and the approval page on the same app.
 *
 * Pinned here because the passkey check reaches a session's confirmer only
 * through createApp's dependencies. A refactor that dropped it would bring
 * the prompt back for people with a passkey, and the other suites, which
 * build the server by hand, would not notice.
 */

import { randomBytes } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { InMemoryPasskeyStore } from '@roster/db';
import { FakeUpstream } from '@roster/testkit';
import { ConnectorRouter } from '../src/connector-router';
import { createApp } from '../src/http';
import { ApproverPasskeys, makeOperatorLink } from '../src/passkeys';
import {
  formatTokenEntry,
  generateToken,
  parseTokenEntries,
  TokenOwnerResolver,
} from '../src/token-auth';
import { WriteApprovals } from '../src/write-approvals';
import { makeHarness } from './harness';
import { SoftPasskey } from './soft-authenticator';

const ORIGIN = 'https://roster.example.com';
const KEY = randomBytes(32);
const token = generateToken();
const ENTRIES = parseTokenEntries(formatTokenEntry('alice', token));
const ALICE = ENTRIES[0]!;

describe('passkey approval, through createApp', () => {
  let http: HttpServer;
  let base: string;
  let client: Client;
  let approvals: WriteApprovals;
  let passkeys: ApproverPasskeys;
  const upstream = new FakeUpstream();
  const prompts: string[] = [];

  beforeAll(async () => {
    const h = makeHarness();
    await h.connect.connect({
      ownerId: ALICE.ownerId,
      provider: 'linear',
      alias: 'business',
      token: {
        providerAccountId: 'u_1',
        accountEmail: 'work@example.com',
        scopes: ['read', 'write'],
        accessToken: 'live-access',
        refreshToken: null,
        accessExpiresAt: null,
      },
    });
    const store = new InMemoryPasskeyStore();
    approvals = new WriteApprovals({ publicOrigin: ORIGIN, key: KEY, entries: ENTRIES });
    passkeys = new ApproverPasskeys({
      store,
      publicOrigin: ORIGIN,
      signInKey: KEY,
      entries: ENTRIES,
    });
    const { app } = createApp({
      resolver: new TokenOwnerResolver({ entries: ENTRIES }),
      deps: {
        router: new ConnectorRouter(h.registry, h.accounts, upstream),
        accounts: h.accounts,
        passkeys: store,
      },
      approvals,
      passkeys,
    });
    http = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

    client = new Client({ name: 'prompts', version: '0' }, { capabilities: { elicitation: {} } });
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      prompts.push(String(req.params.message));
      return { action: 'accept', content: {} };
    });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
  });

  afterAll(async () => {
    await client.close();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });

  async function link(kind: 'add' | 'off'): Promise<string> {
    const { url } = await makeOperatorLink(kind, {
      signInKey: KEY,
      publicOrigin: ORIGIN,
      entry: ALICE,
    });
    return new URL(url).searchParams.get(kind === 'off' ? 'r' : 'e')!;
  }

  async function createIssue(title: string) {
    const res = await client.callTool({
      name: 'linear_create_issue',
      arguments: { account: 'business', team: 'ENG', title },
    });
    const text = (res.content as Array<{ text: string }>)[0]?.text ?? '';
    const ticket = /\/approve\?t=([A-Za-z0-9_-]+)/.exec(text)?.[1];
    return { isError: res.isError === true, text, ticket };
  }

  it('asks in the prompt before anyone has a passkey', async () => {
    const before = upstream.calls.length;
    expect((await createIssue('Before')).isError).toBe(false);
    expect(prompts).toHaveLength(1);
    expect(upstream.calls.length).toBe(before + 1);
  });

  it('sends every change to the approval page once there is one, and never prompts', async () => {
    const op = (await passkeys.readLink(['add'], await link('add')))!;
    const device = new SoftPasskey();
    const created = device.create(await passkeys.registrationOptions(op), { origin: ORIGIN });
    expect((await passkeys.register(op, JSON.stringify(created), 'MacBook')).ok).toBe(true);

    const before = upstream.calls.length;
    const asked = await createIssue('After');
    expect(asked.isError).toBe(true);
    expect(asked.text).toContain('approves changes with a passkey');
    expect(asked.ticket).toBeDefined();
    expect(prompts).toHaveLength(1);
    expect(upstream.calls.length).toBe(before);

    // The page on the same app asks for the passkey, not the token.
    const html = await (await fetch(`${base}/approve?t=${asked.ticket}`)).text();
    expect(html).toContain('Approve with passkey');
    expect(html).not.toContain('name="token"');
  });

  it('keeps a change that waited for a passkey passkey-only after approval is turned off', async () => {
    const waiting = await createIssue('Queued while on');
    const off = (await passkeys.readLink(['off'], await link('off')))!;
    expect(await passkeys.turnOff(off)).toEqual({ ok: true, removed: 1 });

    const page = await fetch(`${base}/approve?t=${waiting.ticket}`);
    expect(page.status).toBe(409);
    expect(await page.text()).toContain('can only be approved with a passkey');
    const before = upstream.calls.length;
    const byToken = await fetch(`${base}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ORIGIN },
      body: new URLSearchParams({ t: waiting.ticket!, token, decision: 'approve' }).toString(),
    });
    expect(byToken.status).toBe(409);
    expect(upstream.calls.length).toBe(before);

    // New changes are asked in the prompt again.
    expect((await createIssue('After off')).isError).toBe(false);
    expect(prompts).toHaveLength(2);
  });
});

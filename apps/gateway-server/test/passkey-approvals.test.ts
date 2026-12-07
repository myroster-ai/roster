/**
 * The whole path for a person who approves with a passkey (ROSTER-2).
 *
 * A real MCP client that CAN show Roster's prompt asks for changes; the page
 * is driven over real HTTP; the passkey answers with real signatures (see
 * soft-authenticator.ts). What is pinned: the prompt is never used, the API
 * token and a remembered browser approve nothing, and the passkey approves
 * the one change it was asked for, once.
 */

import { randomBytes } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { InMemoryPasskeyStore } from '@roster/db';
import { FakeUpstream } from '@roster/testkit';
import { createApprovalRouter } from '../src/approval-routes';
import { ConnectorRouter } from '../src/connector-router';
import { ApproverPasskeys, makeOperatorLink } from '../src/passkeys';
import { createApp } from '../src/http';
import { createRosterServer } from '../src/server';
import {
  formatTokenEntry,
  generateToken,
  parseTokenEntries,
  TokenOwnerResolver,
} from '../src/token-auth';
import { APPROVER_COOKIE, WriteApprovals } from '../src/write-approvals';
import { callText, makeHarness } from './harness';
import { SoftPasskey, type RequestOptions } from './soft-authenticator';

const ORIGIN = 'https://roster.example.com';
const KEY = randomBytes(32);
const aliceToken = generateToken();
const bobToken = generateToken();
const ENTRIES = parseTokenEntries(
  [formatTokenEntry('alice', aliceToken), formatTokenEntry('bob', bobToken)].join(','),
);
const ALICE = ENTRIES.find((e) => e.name === 'alice')!;
const BOB = ENTRIES.find((e) => e.name === 'bob')!;

describe('a person who approves with a passkey', () => {
  let server: HttpServer;
  let base: string;
  let approvals: WriteApprovals;
  let passkeys: ApproverPasskeys;
  let upstream: FakeUpstream;
  const device = new SoftPasskey();
  const prompts: string[] = [];
  const clients: Record<string, Client> = {};

  /** An MCP client that CAN show the prompt, and accepts every one it is shown. */
  async function promptingClient(ownerId: string, deps: Parameters<typeof createRosterServer>[1]) {
    const mcp = createRosterServer({ ownerId }, deps);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: 'prompts', version: '0.0.0' },
      { capabilities: { elicitation: {} } },
    );
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      prompts.push(String(req.params.message));
      return { action: 'accept', content: {} };
    });
    await Promise.all([mcp.connect(st), client.connect(ct)]);
    return client;
  }

  beforeAll(async () => {
    approvals = new WriteApprovals({ publicOrigin: ORIGIN, key: KEY, entries: ENTRIES });
    const store = new InMemoryPasskeyStore();
    passkeys = new ApproverPasskeys({
      store,
      publicOrigin: ORIGIN,
      signInKey: KEY,
      entries: ENTRIES,
    });

    // Alice registers a passkey through an operator's link.
    const { url } = await makeOperatorLink('add', {
      signInKey: KEY,
      publicOrigin: ORIGIN,
      entry: ALICE,
    });
    const link = (await passkeys.readLink(['add'], new URL(url).searchParams.get('e')!))!;
    const created = device.create(await passkeys.registrationOptions(link), { origin: ORIGIN });
    expect((await passkeys.register(link, JSON.stringify(created), 'MacBook')).ok).toBe(true);

    upstream = new FakeUpstream();
    for (const [entry, alias] of [
      [ALICE, 'business'],
      [BOB, 'bob-work'],
    ] as const) {
      const h = makeHarness();
      await h.connect.connect({
        ownerId: entry.ownerId,
        provider: 'linear',
        alias,
        token: {
          providerAccountId: `u_${entry.name}`,
          accountEmail: `${entry.name}@example.com`,
          scopes: ['read', 'write'],
          accessToken: `live-access-${entry.name}`,
          refreshToken: null,
          accessExpiresAt: null,
        },
      });
      const router = new ConnectorRouter(h.registry, h.accounts, upstream);
      clients[entry.name] = await promptingClient(entry.ownerId, {
        router,
        accounts: h.accounts,
        approvals,
        passkeys: store,
      });
    }

    const app = express();
    app.use(express.json());
    app.use(createApprovalRouter(approvals, passkeys));
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  /** Alice asks for an issue; returns the ticket from the link in the answer. */
  async function ask(title = 'Ship it'): Promise<{ ticket: string; text: string }> {
    const res = await callText(clients.alice!, 'linear_create_issue', {
      account: 'business',
      team: 'ENG',
      title,
    });
    const link = /https:\/\/roster\.example\.com\/approve\?t=([A-Za-z0-9_-]+)/.exec(res.text);
    return { ticket: link?.[1] ?? '', text: res.text };
  }

  const post = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(`${base}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: ORIGIN,
        ...headers,
      },
      body: new URLSearchParams(fields).toString(),
      redirect: 'manual',
    });

  /** What the page's script does: fetch options, ask the passkey, return its answer. */
  async function passkeyAnswer(ticket: string, origin = ORIGIN): Promise<string> {
    const res = await fetch(`${base}/approve/passkey-options`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ ref: ticket }),
    });
    expect(res.status).toBe(200);
    device.counter += 1;
    return JSON.stringify(device.get((await res.json()) as RequestOptions, { origin }));
  }

  it('is not shown the prompt, even by a client that can show one, and gets a link', async () => {
    const before = upstream.calls.length;
    const { ticket, text } = await ask();
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(text).toContain('approves changes with a passkey');
    // The assistant can offer the way out of approving each change.
    expect(text).toContain('they can trust it');
    expect(text).toContain('which they approve once with their passkey');
    expect(prompts).toEqual([]);
    expect(upstream.calls.length).toBe(before);
  });

  it('sees a page that asks for the passkey, not the token, and may run only its own script', async () => {
    const { ticket } = await ask();
    const res = await fetch(`${base}/approve?t=${ticket}`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('Approve with passkey');
    expect(html).toContain('data-passkey="approve"');
    expect(html).toContain('<code>trust linear business</code>');
    expect(html).toContain('That asks for your passkey once.');
    expect(html).not.toContain('name="token"');
    const policy = res.headers.get('Content-Security-Policy') ?? '';
    expect(policy).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'/);
    expect(policy).toContain("connect-src 'self'");
    expect(policy).toContain("default-src 'none'");
  });

  it('is not approved with the API token, and the change stays waiting', async () => {
    const before = upstream.calls.length;
    const { ticket } = await ask();
    const res = await post({ t: ticket, token: aliceToken, remember: '1', decision: 'approve' });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('The passkey did not confirm this. Nothing was changed.');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(upstream.calls.length).toBe(before);
    expect(approvals.peek(ticket)).toBeDefined();
  });

  it('is not approved by a browser remembered before the passkey', async () => {
    const before = upstream.calls.length;
    const { ticket } = await ask();
    const cookie = `${APPROVER_COOKIE}=${await approvals.rememberValue(ALICE)}`;
    const res = await post({ t: ticket, decision: 'approve' }, { Cookie: cookie });
    expect(res.status).toBe(403);
    expect(upstream.calls.length).toBe(before);
  });

  it('is approved with the passkey, once', async () => {
    const before = upstream.calls.length;
    const { ticket } = await ask('With a passkey');
    const credential = await passkeyAnswer(ticket);
    const res = await post({ t: ticket, decision: 'approve', credential });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Roster made the change');
    expect(upstream.calls.length).toBe(before + 1);
    expect(upstream.lastCall()?.args).toMatchObject({ title: 'With a passkey' });
    // The same answer again: the change is spent, and so is the challenge.
    const again = await post({ t: ticket, decision: 'approve', credential });
    expect(again.status).toBe(400);
    expect(upstream.calls.length).toBe(before + 1);
  });

  it('is not approved with an answer the passkey gave another site', async () => {
    const before = upstream.calls.length;
    const { ticket } = await ask();
    const credential = await passkeyAnswer(ticket, 'https://evil.example');
    const res = await post({ t: ticket, decision: 'approve', credential });
    expect(res.status).toBe(403);
    expect(upstream.calls.length).toBe(before);
  });

  it('declines with the passkey too, and nothing is changed', async () => {
    const before = upstream.calls.length;
    const { ticket } = await ask();
    const unconfirmed = await post({ t: ticket, decision: 'decline' });
    expect(unconfirmed.status).toBe(403);
    expect(approvals.peek(ticket)).toBeDefined();
    const res = await post({
      t: ticket,
      decision: 'decline',
      credential: await passkeyAnswer(ticket),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Nothing was changed');
    expect(upstream.calls.length).toBe(before);
  });

  it('takes no decision it was not given, so a missing one is never an approval', async () => {
    const before = upstream.calls.length;
    const { ticket } = await ask();
    const credential = await passkeyAnswer(ticket);
    for (const decision of [undefined, '', 'yes']) {
      const fields: Record<string, string> = { t: ticket, credential };
      if (decision !== undefined) fields.decision = decision;
      const res = await post(fields);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('Choose Approve or Decline. Nothing was changed.');
    }
    expect(upstream.calls.length).toBe(before);
    expect(approvals.peek(ticket)).toBeDefined();
  });

  it('drops a change after five answers that do not confirm it', async () => {
    const before = upstream.calls.length;
    const { ticket } = await ask();
    for (let i = 1; i <= 5; i++) {
      const credential = await passkeyAnswer(ticket, 'https://evil.example');
      const res = await post({ t: ticket, decision: 'approve', credential });
      expect(res.status).toBe(403);
      if (i === 5) expect(await res.text()).toContain('dropped after 5 attempts');
    }
    expect(approvals.peek(ticket)).toBeUndefined();
    expect(upstream.calls.length).toBe(before);
  });

  it('gives no challenge to a request from another site', async () => {
    const { ticket } = await ask();
    const res = await fetch(`${base}/approve/passkey-options`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ ref: ticket }),
    });
    expect(res.status).toBe(403);
  });

  it('sends account changes to the page as well, such as trusting an account', async () => {
    const res = await callText(clients.alice!, 'roster_set_account_mode', {
      provider: 'linear',
      account: 'business',
      mode: 'trusted',
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('approves changes with a passkey');
    // Trust would not skip this one, so it is not offered.
    expect(res.text).not.toContain('trust it');
    expect(prompts).toEqual([]);
  });

  it('changes nothing for a person without a passkey', async () => {
    const before = upstream.calls.length;
    const res = await callText(clients.bob!, 'linear_create_issue', {
      account: 'bob-work',
      team: 'ENG',
      title: 'Prompted',
    });
    expect(res.isError).toBe(false);
    expect(prompts).toHaveLength(1);
    expect(upstream.calls.length).toBe(before + 1);
  });
});

describe('wiring', () => {
  it('will not start with an approval page and a passkey store but no passkey service', () => {
    // Otherwise the page would offer the token form to someone with a passkey.
    const store = new InMemoryPasskeyStore();
    const approvals = new WriteApprovals({ publicOrigin: ORIGIN, key: KEY, entries: ENTRIES });
    const resolver = new TokenOwnerResolver({ entries: ENTRIES });
    expect(() => createApp({ resolver, deps: { passkeys: store }, approvals })).toThrow(
      'no passkey service',
    );
    const passkeys = new ApproverPasskeys({
      store,
      publicOrigin: ORIGIN,
      signInKey: KEY,
      entries: ENTRIES,
    });
    expect(() =>
      createApp({ resolver, deps: { passkeys: store }, approvals, passkeys }),
    ).not.toThrow();
  });
});

describe('when the passkey store fails', () => {
  it('answers the approval page with an error page, and the process carries on', async () => {
    const reports: string[] = [];
    const approvals = new WriteApprovals({ publicOrigin: ORIGIN, key: KEY, entries: ENTRIES });
    const broken = new InMemoryPasskeyStore();
    broken.hasAny = () => Promise.reject(new Error('connection refused'));
    const passkeys = new ApproverPasskeys({
      store: broken,
      publicOrigin: ORIGIN,
      signInKey: KEY,
      entries: ENTRIES,
    });
    const app = express();
    app.use(createApprovalRouter(approvals, passkeys, (line) => reports.push(line)));
    const server: HttpServer = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const { url } = approvals.offer(ALICE.ownerId, {
        provider: 'linear',
        alias: 'business',
        accountEmail: null,
        tool: 'linear_create_issue',
        args: {},
        perform: async () => ({ ok: true, detail: '' }),
      });
      const port = (server.address() as AddressInfo).port;
      const res = await fetch(`http://127.0.0.1:${port}/approve${new URL(url).search}`);
      expect(res.status).toBe(500);
      expect(await res.text()).toContain('Nothing was changed');
      expect(reports.at(-1)).toContain('GET /approve failed (Error: connection refused)');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

/**
 * Approval links: a change asked for from a client that cannot show Roster's
 * prompt waits for the person on a page, and only the person can decide it.
 *
 * The first half drives the store directly. The second half is the whole
 * path: an MCP client without elicitation asks for a Linear issue, gets a link,
 * and the page is driven over real HTTP, cookies and all.
 */

import { randomBytes } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { FakeUpstream } from '@roster/testkit';
import { createApprovalRouter } from '../src/approval-routes';
import { ConnectorRouter } from '../src/connector-router';
import { createRosterServer } from '../src/server';
import {
  formatTokenEntry,
  generateToken,
  ownerIdForName,
  parseTokenEntries,
} from '../src/token-auth';
import { APPROVAL_TTL_MS, APPROVER_COOKIE, WriteApprovals } from '../src/write-approvals';
import type { WriteRequest } from '../src/write-gate';
import { callText, makeHarness } from './harness';

const ORIGIN = 'https://roster.example.com';
const KEY = randomBytes(32);
const aliceToken = generateToken();
const bobToken = generateToken();
const entriesFor = (tokens: Record<string, string>) =>
  parseTokenEntries(
    Object.entries(tokens)
      .map(([name, token]) => formatTokenEntry(name, token))
      .join(','),
  );
const ENTRIES = entriesFor({ alice: aliceToken, bob: bobToken });
const ALICE = ENTRIES.find((e) => e.name === 'alice')!;
const BOB = ENTRIES.find((e) => e.name === 'bob')!;

function approvalsWith(over: Partial<ConstructorParameters<typeof WriteApprovals>[0]> = {}) {
  const clock = { now: Date.UTC(2026, 10, 30, 12, 0, 0) };
  const events: string[] = [];
  const approvals = new WriteApprovals({
    publicOrigin: ORIGIN,
    key: KEY,
    entries: ENTRIES,
    now: () => clock.now,
    onEvent: (line) => events.push(line),
    ...over,
  });
  return { approvals, clock, events };
}

const REQUEST: WriteRequest = {
  provider: 'linear',
  alias: 'business',
  accountEmail: 'work@example.com',
  tool: 'linear_create_issue',
  args: { team: 'ENG', title: 'Ship it' },
};

function offer(approvals: WriteApprovals, perform = async () => ({ ok: true, detail: '' })) {
  const { url } = approvals.offer(ALICE.ownerId, { ...REQUEST, perform });
  return new URL(url).searchParams.get('t') as string;
}

describe('a pending change', () => {
  it('is a link on this Roster, and shows what will be done but not how', () => {
    const { approvals } = approvalsWith();
    const { url, expiresInMinutes } = approvals.offer(ALICE.ownerId, {
      ...REQUEST,
      perform: async () => ({ ok: true, detail: '' }),
    });
    expect(url).toMatch(/^https:\/\/roster\.example\.com\/approve\?t=[A-Za-z0-9_-]{43}$/);
    expect(expiresInMinutes).toBe(10);
    const view = approvals.peek(new URL(url).searchParams.get('t') as string);
    expect(view).toMatchObject({ ownerId: ALICE.ownerId, ownerName: 'alice', request: REQUEST });
    expect(view?.request).not.toHaveProperty('perform');
  });

  it('runs once when its owner approves', async () => {
    const { approvals, events } = approvalsWith();
    let runs = 0;
    const ticket = offer(approvals, async () => {
      runs += 1;
      return { ok: true, detail: '' };
    });
    expect(await approvals.decide(ticket, ALICE, 'approve')).toEqual({
      kind: 'done',
      outcome: { ok: true, detail: '' },
    });
    expect(await approvals.decide(ticket, ALICE, 'approve')).toEqual({ kind: 'expired' });
    expect(runs).toBe(1);
    expect(events).toContain(
      'approvals: alice approved linear_create_issue on linear "business"; done',
    );
  });

  it('cannot be decided, or used up, by anyone else', async () => {
    const { approvals } = approvalsWith();
    let runs = 0;
    const ticket = offer(approvals, async () => {
      runs += 1;
      return { ok: true, detail: '' };
    });
    expect(await approvals.decide(ticket, BOB, 'approve')).toEqual({
      kind: 'not-yours',
      ownerName: 'alice',
    });
    expect(await approvals.decide(ticket, BOB, 'decline')).toMatchObject({ kind: 'not-yours' });
    expect(runs).toBe(0);
    expect((await approvals.decide(ticket, ALICE, 'approve')).kind).toBe('done');
  });

  it('is dropped, not run, when declined', async () => {
    const { approvals } = approvalsWith();
    let runs = 0;
    const ticket = offer(approvals, async () => {
      runs += 1;
      return { ok: true, detail: '' };
    });
    expect(await approvals.decide(ticket, ALICE, 'decline')).toEqual({ kind: 'declined' });
    expect(await approvals.decide(ticket, ALICE, 'approve')).toEqual({ kind: 'expired' });
    expect(runs).toBe(0);
  });

  it('expires after ten minutes', async () => {
    const { approvals, clock } = approvalsWith();
    const ticket = offer(approvals);
    clock.now += APPROVAL_TTL_MS + 1;
    expect(approvals.peek(ticket)).toBeUndefined();
    expect(await approvals.decide(ticket, ALICE, 'approve')).toEqual({ kind: 'expired' });
  });

  it('reports a change that threw as failed, without what it threw verbatim', async () => {
    const { approvals } = approvalsWith();
    const ticket = offer(approvals, async () => {
      throw new Error('upstream said Bearer lin_api_abcdefghijklmnopqrstuvwxyz0123456789');
    });
    const result = await approvals.decide(ticket, ALICE, 'approve');
    expect(result).toMatchObject({ kind: 'done', outcome: { ok: false } });
    expect(JSON.stringify(result)).not.toContain('lin_api_abcdefghijklmnopqrstuvwxyz');
  });

  it('keeps at most twenty per person, dropping the oldest', () => {
    const { approvals } = approvalsWith();
    const first = offer(approvals);
    for (let i = 0; i < 20; i += 1) offer(approvals);
    expect(approvals.peek(first)).toBeUndefined();
  });

  it('refuses a ticket it never made', async () => {
    const { approvals } = approvalsWith();
    expect(approvals.peek('made-up')).toBeUndefined();
    expect(approvals.peek('')).toBeUndefined();
    expect(approvals.peek('x'.repeat(10_000))).toBeUndefined();
    expect(await approvals.decide('made-up', ALICE, 'approve')).toEqual({ kind: 'expired' });
  });
});

describe('the browser that remembers who approves', () => {
  it('is known again by its cookie', async () => {
    const { approvals } = approvalsWith();
    const cookie = await approvals.rememberValue(ALICE);
    expect((await approvals.approverFromCookie(cookie))?.name).toBe('alice');
  });

  it('is forgotten when the token is replaced, after thirty days, or by another Roster', async () => {
    const { approvals, clock } = approvalsWith();
    const cookie = await approvals.rememberValue(ALICE);

    const replaced = approvalsWith({ entries: entriesFor({ alice: generateToken() }) }).approvals;
    expect(await replaced.approverFromCookie(cookie)).toBeUndefined();

    const other = approvalsWith({ key: randomBytes(32) }).approvals;
    expect(await other.approverFromCookie(cookie)).toBeUndefined();

    clock.now += 31 * 24 * 60 * 60 * 1000;
    expect(await approvals.approverFromCookie(cookie)).toBeUndefined();
  });

  it('is not fooled by an edited cookie or a sign-in token', async () => {
    const { approvals } = approvalsWith();
    const [header, , signature] = (await approvals.rememberValue(BOB)).split('.');
    const body = Buffer.from(JSON.stringify({ sub: 'alice', use: 'approver' })).toString(
      'base64url',
    );
    expect(await approvals.approverFromCookie(`${header}.${body}.${signature}`)).toBeUndefined();
    expect(await approvals.approverFromCookie('')).toBeUndefined();
    expect(await approvals.approverFromCookie(undefined)).toBeUndefined();
  });
});

describe('asking for a change from a client that cannot show the prompt', () => {
  const OWNER = ownerIdForName('alice');
  let server: HttpServer;
  let base: string;
  let approvals: WriteApprovals;
  let upstream: FakeUpstream;
  let client: Client;

  beforeAll(async () => {
    ({ approvals } = approvalsWith({ now: Date.now }));
    const h = makeHarness();
    await h.connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'business',
      token: {
        providerAccountId: 'u_1',
        accountEmail: 'work@example.com',
        scopes: ['read', 'write'],
        accessToken: 'live-access',
        refreshToken: 'live-refresh',
        accessExpiresAt: null,
      },
    });
    upstream = new FakeUpstream();
    const router = new ConnectorRouter(h.registry, h.accounts, upstream);
    // No confirmWrite: the server asks through the client, and this client
    // advertises no elicitation, which is ChatGPT's case.
    const mcp = createRosterServer({ ownerId: OWNER }, { router, accounts: h.accounts, approvals });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'no-prompts', version: '0.0.0' });
    await Promise.all([mcp.connect(st), client.connect(ct)]);

    const app = express();
    app.use(createApprovalRouter(approvals));
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  /** Ask for an issue and return the ticket from the link in the answer. */
  async function ask(title = 'Ship it'): Promise<{ ticket: string; text: string }> {
    const res = await callText(client, 'linear_create_issue', {
      account: 'business',
      team: 'ENG',
      title,
    });
    expect(res.isError).toBe(true);
    const link = /https:\/\/roster\.example\.com\/approve\?t=([A-Za-z0-9_-]+)/.exec(res.text);
    return { ticket: link?.[1] ?? '', text: res.text };
  }

  const page = (ticket: string, cookie?: string) =>
    fetch(`${base}/approve?t=${ticket}`, { headers: cookie ? { Cookie: cookie } : {} });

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

  it('answers with a link instead of making the change', async () => {
    const before = upstream.calls.length;
    const { ticket, text } = await ask();
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(text).toContain('Write not performed.');
    expect(text).toContain('The change is made when they approve it there, not now');
    expect(text).toContain('Do not open it yourself.');
    expect(upstream.calls.length).toBe(before);
  });

  it('shows the account, the tool and every argument, under strict headers, and asks for the token', async () => {
    const { ticket } = await ask('A <b>bold</b> title');
    const res = await page(ticket);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('work@example.com');
    expect(html).toContain('linear_create_issue');
    expect(html).toContain('A &lt;b&gt;bold&lt;/b&gt; title');
    expect(html).toContain('<td>ENG</td>');
    expect(html).toContain('the Roster of\n       <strong>alice</strong>');
    expect(html).toContain('name="token"');
    const policy = res.headers.get('Content-Security-Policy') ?? '';
    expect(policy).toContain("form-action 'self';");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).not.toContain('script-src');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    // Opening the page decides nothing: a link preview does exactly this.
    expect(approvals.peek(ticket)).toBeDefined();
  });

  it('shows an `account` that roster_call passes on, and no invisible characters', async () => {
    const res = await callText(client, 'roster_call', {
      provider: 'linear',
      account: 'business',
      tool: 'save_issue',
      args: { account: 'someone-else', title: 'gro.elpmaxe@\u202Eevil\u200B' },
    });
    const ticket = /approve\?t=([A-Za-z0-9_-]+)/.exec(res.text)?.[1] ?? '';
    const html = await (await page(ticket)).text();
    expect(html).toContain('<th>account</th><td>someone-else</td>');
    expect(html).toContain('<td>gro.elpmaxe@evil</td>');
    expect(html).not.toMatch(/[\u202E\u200B]/);
  });

  it('does nothing without the token, with a wrong one, or posted from another site', async () => {
    const before = upstream.calls.length;
    const { ticket } = await ask();
    expect((await post({ t: ticket, decision: 'approve' })).status).toBe(403);
    expect((await post({ t: ticket, decision: 'approve', token: generateToken() })).status).toBe(
      403,
    );
    expect(
      (
        await post(
          { t: ticket, decision: 'approve', token: aliceToken },
          { Origin: 'https://attacker.example' },
        )
      ).status,
    ).toBe(403);
    expect(upstream.calls.length).toBe(before);
    expect(approvals.peek(ticket)).toBeDefined();
  });

  it('drops a change after five attempts with a wrong token, and changes nothing', async () => {
    const before = upstream.calls.length;
    const { ticket } = await ask();
    for (let i = 1; i < 5; i++) {
      const res = await post({ t: ticket, decision: 'approve', token: generateToken() });
      expect(res.status).toBe(403);
      expect(await res.text()).toContain('That is not a token for this Roster.');
    }
    const fifth = await post({ t: ticket, decision: 'approve', token: generateToken() });
    expect(await fifth.text()).toContain('dropped after 5 attempts');
    expect(approvals.peek(ticket)).toBeUndefined();
    // The right token comes too late: the change is gone.
    const late = await post({ t: ticket, decision: 'approve', token: aliceToken });
    expect(late.status).toBe(400);
    expect(upstream.calls.length).toBe(before);
  });

  it('accepts the click of a real browser, which sends Origin: null from this page', async () => {
    // The page sends Referrer-Policy: no-referrer, so the browser's POST
    // carries `Origin: null` with `Sec-Fetch-Site: same-origin`. Every live
    // Approve was refused until this was handled.
    const { ticket } = await ask();
    const fromElsewhere = await post(
      { t: ticket, decision: 'decline', token: aliceToken },
      { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' },
    );
    expect(fromElsewhere.status).toBe(403);
    const real = await post(
      { t: ticket, decision: 'decline', token: aliceToken },
      { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' },
    );
    expect(real.status).toBe(200);
  });

  it('refuses another person’s token and keeps the change waiting', async () => {
    const { ticket } = await ask();
    const res = await post({ t: ticket, decision: 'approve', token: bobToken });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('only they can decide it');
    expect(approvals.peek(ticket)).toBeDefined();
  });

  it('does not count a post with no token at all, which an expired browser sends', async () => {
    const { ticket } = await ask();
    for (let i = 0; i < 6; i++) {
      const res = await post({ t: ticket, decision: 'approve' });
      expect(await res.text()).toContain('Enter your Roster token to decide.');
    }
    expect(approvals.peek(ticket)).toBeDefined();
  });

  it('says the link expired, not that tries ran out, when a decided change is posted again', async () => {
    const { ticket } = await ask();
    expect((await post({ t: ticket, decision: 'approve', token: aliceToken })).status).toBe(200);
    const again = await post({ t: ticket, decision: 'approve', token: generateToken() });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain('Link expired');
  });

  it('makes the change with the person’s token, once, and remembers the browser', async () => {
    const before = upstream.calls.length;
    const { ticket } = await ask('Approved on the page');
    const res = await post({ t: ticket, decision: 'approve', token: aliceToken, remember: '1' });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Roster made the change');
    expect(upstream.calls.length).toBe(before + 1);
    expect(upstream.lastCall()).toMatchObject({
      tool: 'save_issue',
      accessToken: 'live-access',
      args: { team: 'ENG', title: 'Approved on the page' },
    });

    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(new RegExp(`^${APPROVER_COOKIE}=`));
    expect(cookie).toContain('Path=/approve');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Secure');

    const again = await post({ t: ticket, decision: 'approve', token: aliceToken });
    expect(again.status).toBe(400);
    expect(upstream.calls.length).toBe(before + 1);
  });

  it('lets a remembered browser decide with one click, and declining changes nothing', async () => {
    const first = await ask();
    const remembered = (
      await post({ t: first.ticket, decision: 'decline', token: aliceToken, remember: '1' })
    ).headers.get('set-cookie');
    const cookie = (remembered ?? '').split(';')[0] as string;

    const { ticket } = await ask('One click');
    const shown = await (await page(ticket, cookie)).text();
    expect(shown).toContain('Deciding as <strong>alice</strong>');
    expect(shown).not.toContain('name="token"');

    const before = upstream.calls.length;
    const res = await post({ t: ticket, decision: 'approve' }, { Cookie: cookie });
    expect(res.status).toBe(200);
    expect(upstream.calls.length).toBe(before + 1);
  });

  it('does not set a cookie when the person unticks the box', async () => {
    const { ticket } = await ask();
    const res = await post({ t: ticket, decision: 'decline', token: aliceToken });
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('answers an unknown link with one page that says nothing about why', async () => {
    const res = await page('made-up');
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Link expired');
  });
});

describe('a Roster management change through the page', () => {
  it('renames an account once its owner approves the link', async () => {
    const OWNER = ownerIdForName('alice');
    const { approvals } = approvalsWith({ now: Date.now });
    const h = makeHarness();
    await h.connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'work',
      token: {
        providerAccountId: 'u_1',
        accountEmail: 'work@example.com',
        scopes: ['read'],
        accessToken: 'a',
        refreshToken: 'r',
        accessExpiresAt: null,
      },
    });
    const mcp = createRosterServer({ ownerId: OWNER }, { accounts: h.accounts, approvals });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'no-prompts', version: '0.0.0' });
    await Promise.all([mcp.connect(st), client.connect(ct)]);

    const res = await callText(client, 'roster_rename_account', {
      provider: 'linear',
      account: 'work',
      new_name: 'acme',
    });
    expect(res.isError).toBe(true);
    const ticket = /\/approve\?t=([A-Za-z0-9_-]+)/.exec(res.text)?.[1] ?? '';
    expect(approvals.peek(ticket)?.request).toMatchObject({ impact: 'RENAME', alias: 'work' });
    expect((await h.accounts.listAccounts(OWNER)).map((a) => a.alias)).toEqual(['work']);

    expect(await approvals.decide(ticket, ALICE, 'approve')).toMatchObject({
      kind: 'done',
      outcome: { ok: true },
    });
    expect((await h.accounts.listAccounts(OWNER)).map((a) => a.alias)).toEqual(['acme']);
  });
});

/**
 * The write gate on MANAGEMENT tools.
 *
 * The first version of the gate covered connector tools only, because
 * `createRosterServer` checked the management map BEFORE the router and
 * `isMutating` was only ever consulted on the router path. So creating a Linear
 * issue prompted, and `roster_disconnect_account` — which drops the stored
 * credential and, now that revocation works, irreversibly kills the token at the
 * provider — did not. Verified live on 2026-08-04 by deleting a real account
 * with no prompt shown, in the same session where a write DID prompt.
 *
 * The inconsistency was the dangerous part. A user who has seen the gate
 * reasonably assumes it covers everything destructive, so its absence on the one
 * irreversible tool is worse than having no gate at all.
 *
 * These tests drive a real MCP client over an in-memory transport, so the path
 * under test is the one production runs.
 */

import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createRosterServer } from '../src/server';
import type { WriteConfirmer, WriteRequest } from '../src/write-gate';
import { makeHarness } from './harness';

const OWNER = '00000000-0000-4000-8000-0000000000dd';

/** Records what it was asked, so the prompt's CONTENT can be asserted. */
class SpyConfirmer implements WriteConfirmer {
  readonly seen: WriteRequest[] = [];
  constructor(private readonly approve: boolean) {}
  async confirm(req: WriteRequest) {
    this.seen.push(req);
    return this.approve
      ? { approved: true }
      : { approved: false, reason: 'The user declined this write.' };
  }
}

async function harness(confirmWrite?: WriteConfirmer) {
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
  const server = createRosterServer({ ownerId: OWNER, confirmWrite }, { accounts: h.accounts });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { client, accounts: h.accounts };
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  const text = ((res.content ?? []) as Array<{ text?: string }>)[0]?.text ?? '';
  return { text, isError: res.isError === true };
}

const stillConnected = async (accounts: Awaited<ReturnType<typeof harness>>['accounts']) =>
  (await accounts.listAccounts(OWNER)).some((a) => a.alias === 'business');

describe('roster_disconnect_account is gated', () => {
  it('does not disconnect when the user declines', async () => {
    const confirmer = new SpyConfirmer(false);
    const { client, accounts } = await harness(confirmer);

    const res = await call(client, 'roster_disconnect_account', {
      provider: 'linear',
      account: 'business',
    });

    expect(res.isError).toBe(true);
    expect(res.text).toContain('Not performed');
    // The account surviving is the assertion that matters. A refusal message
    // over a deleted account would be the same bug wearing a warning label.
    expect(await stillConnected(accounts)).toBe(true);
  });

  it('disconnects once the user approves', async () => {
    const confirmer = new SpyConfirmer(true);
    const { client, accounts } = await harness(confirmer);

    const res = await call(client, 'roster_disconnect_account', {
      provider: 'linear',
      account: 'business',
    });

    expect(res.isError).toBe(false);
    expect(JSON.parse(res.text).disconnected).toBe(true);
    expect(await stillConnected(accounts)).toBe(false);
  });

  it('names the account and the real impact in the prompt', async () => {
    const confirmer = new SpyConfirmer(false);
    const { client } = await harness(confirmer);
    await call(client, 'roster_disconnect_account', { provider: 'linear', account: 'business' });

    const [req] = confirmer.seen;
    expect(req?.alias).toBe('business');
    // The email is the whole point: two aliases of one person are otherwise
    // indistinguishable in a prompt, and disconnecting the wrong one is final.
    expect(req?.accountEmail).toBe('work@example.com');
    expect(req?.tool).toBe('roster_disconnect_account');
    // "perform a WRITE" would undersell an irreversible revocation.
    expect(req?.impact).toMatch(/DISCONNECT/);
  });

  it('refuses when the client cannot show a prompt, instead of proceeding', async () => {
    // No confirmer supplied, so the server falls back to eliciting through the
    // client — and this client advertises no elicitation capability. Fail
    // CLOSED: a gate that degrades to "allow" on a client that cannot prompt is
    // not a gate, and this is the exact configuration the live bug ran under.
    const { client, accounts } = await harness();

    const res = await call(client, 'roster_disconnect_account', {
      provider: 'linear',
      account: 'business',
    });

    expect(res.isError).toBe(true);
    expect(await stillConnected(accounts)).toBe(true);
  });

  it('fails an unknown alias WITHOUT prompting', async () => {
    const confirmer = new SpyConfirmer(true);
    const { client } = await harness(confirmer);

    const res = await call(client, 'roster_disconnect_account', {
      provider: 'linear',
      account: 'no-such-alias',
    });

    expect(res.isError).toBe(true);
    // Nobody should be asked to approve something that was never going to
    // happen — and a prompt naming a foreign alias would leak its existence.
    expect(confirmer.seen).toHaveLength(0);
  });
});

describe('read-only management tools are not gated', () => {
  it('lists accounts with no confirmer wired at all', async () => {
    const { client } = await harness();
    const res = await call(client, 'roster_list_accounts', {});
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.text)).toHaveLength(1);
  });

  it('lists providers with no confirmer wired at all', async () => {
    const { client } = await harness();
    const res = await call(client, 'roster_list_providers', {});
    expect(res.isError).toBe(false);
  });

  it('never prompts for a read', async () => {
    const confirmer = new SpyConfirmer(true);
    const { client } = await harness(confirmer);
    await call(client, 'roster_list_accounts', {});
    await call(client, 'roster_list_providers', {});
    expect(confirmer.seen).toHaveLength(0);
  });
});

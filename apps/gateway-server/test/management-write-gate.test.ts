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
import { DEFAULT_RATE_LIMITS, RateLimiter } from '../src/rate-limit';
import { createRosterServer, type RosterServerDeps } from '../src/server';
import type { ApprovalOutcome, WriteConfirmer, WriteRequest } from '../src/write-gate';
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

async function harness(confirmWrite?: WriteConfirmer, extra: Partial<RosterServerDeps> = {}) {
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
  /** A second account of the same owner, through the real connect path. */
  const connectAnother = (alias: string, providerAccountId: string) =>
    h.connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias,
      token: {
        providerAccountId,
        accountEmail: `${alias}@example.com`,
        scopes: ['read', 'write'],
        accessToken: `access-${alias}`,
        refreshToken: `refresh-${alias}`,
        accessExpiresAt: null,
      },
    });
  const server = createRosterServer(
    { ownerId: OWNER, confirmWrite },
    { accounts: h.accounts, ...extra },
  );
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { client, accounts: h.accounts, connectAnother };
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

describe('roster_rename_account', () => {
  const aliases = async (accounts: Awaited<ReturnType<typeof harness>>['accounts']) =>
    (await accounts.listAccounts(OWNER)).map((a) => a.alias);
  const rename = (client: Client, new_name: string, account = 'business') =>
    call(client, 'roster_rename_account', { provider: 'linear', account, new_name });

  it('renames once the user approves, and the account keeps working under its new name', async () => {
    const { client, accounts } = await harness(new SpyConfirmer(true));

    const res = await rename(client, 'acme');

    expect(res.isError).toBe(false);
    expect(JSON.parse(res.text)).toMatchObject({
      renamed: true,
      alias: 'acme',
      previousAlias: 'business',
    });
    expect(await aliases(accounts)).toEqual(['acme']);
    // The stored token is bound to the provider account, not to the name, so
    // it still decrypts: nothing has to be approved at the provider again.
    const resolved = await accounts.getAccessToken({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'acme',
    });
    expect(resolved.accessToken).toBe('live-access');
  });

  it('does not rename when the user declines', async () => {
    const { client, accounts } = await harness(new SpyConfirmer(false));
    const res = await rename(client, 'acme');
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Not performed');
    expect(await aliases(accounts)).toEqual(['business']);
  });

  it('names the account, the change and the new name in the prompt', async () => {
    const confirmer = new SpyConfirmer(false);
    const { client } = await harness(confirmer);
    await rename(client, 'acme');

    const [req] = confirmer.seen;
    expect(req?.alias).toBe('business');
    expect(req?.accountEmail).toBe('work@example.com');
    expect(req?.tool).toBe('roster_rename_account');
    expect(req?.impact).toBe('RENAME');
    expect(req?.args).toMatchObject({ new_name: 'acme' });
  });

  it('refuses when the client cannot show a prompt', async () => {
    const { client, accounts } = await harness();
    const res = await rename(client, 'acme');
    expect(res.isError).toBe(true);
    expect(await aliases(accounts)).toEqual(['business']);
  });

  it('refuses an unknown account, a bad name or a name in use, WITHOUT prompting', async () => {
    const confirmer = new SpyConfirmer(true);
    const { client, accounts, connectAnother } = await harness(confirmer);
    await connectAnother('personal', 'u_2');

    const unknown = await rename(client, 'acme', 'no-such-alias');
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('No connected account');

    const bad = await rename(client, 'has spaces');
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('Invalid alias');

    const taken = await rename(client, 'personal');
    expect(taken.isError).toBe(true);
    expect(taken.text).toContain('already have a "linear" account named "personal"');

    expect(confirmer.seen).toHaveLength(0);
    expect(await aliases(accounts)).toEqual(['business', 'personal']);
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

describe('the account, between approval and the action', () => {
  /** While the person is asked, "business" is renamed and the name given to another account. */
  const swapDuringPrompt = (
    approved: boolean,
    h: { current?: Awaited<ReturnType<typeof harness>> },
    keep: { perform?: () => Promise<ApprovalOutcome> },
  ): WriteConfirmer => ({
    confirm: async (req) => {
      keep.perform = req.perform;
      const { accounts, connectAnother } = h.current!;
      await accounts.rename({ ownerId: OWNER, provider: 'linear', alias: 'business' }, 'old');
      await connectAnother('business', 'u_2');
      return approved ? { approved: true } : { approved: false, reason: 'Waiting on the page.' };
    },
  });

  const emails = async (accounts: Awaited<ReturnType<typeof harness>>['accounts']) =>
    (await accounts.listAccounts(OWNER)).map((a) => `${a.alias}=${a.accountEmail}`).sort();

  it('does not disconnect another account that took the name while the prompt waited', async () => {
    const h: { current?: Awaited<ReturnType<typeof harness>> } = {};
    h.current = await harness(swapDuringPrompt(true, h, {}));
    const res = await call(h.current.client, 'roster_disconnect_account', {
      provider: 'linear',
      account: 'business',
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('no longer the account this was approved for');
    expect(await emails(h.current.accounts)).toEqual([
      'business=business@example.com',
      'old=work@example.com',
    ]);
  });

  it('does the same on the approval page', async () => {
    const h: { current?: Awaited<ReturnType<typeof harness>> } = {};
    const keep: { perform?: () => Promise<ApprovalOutcome> } = {};
    h.current = await harness(swapDuringPrompt(false, h, keep));
    await call(h.current.client, 'roster_disconnect_account', {
      provider: 'linear',
      account: 'business',
    });
    const outcome = await keep.perform!();
    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain('no longer the account this was approved for');
    expect(await emails(h.current.accounts)).toHaveLength(2);
  });

  it('acts from the approval page when nothing changed', async () => {
    const keep: { perform?: () => Promise<ApprovalOutcome> } = {};
    const { client, accounts } = await harness({
      confirm: async (req) => {
        keep.perform = req.perform;
        return { approved: false, reason: 'Waiting on the page.' };
      },
    });
    await call(client, 'roster_set_account_mode', {
      provider: 'linear',
      account: 'business',
      mode: 'read-only',
    });
    expect((await keep.perform!()).ok).toBe(true);
    expect((await accounts.listAccounts(OWNER))[0]?.writeMode).toBe('read-only');
  });
});

describe('account changes are rate limited', () => {
  it('refuses past the budget before anyone is asked, and leaves reads alone', async () => {
    const confirmer = new SpyConfirmer(true);
    const rateLimiter = new RateLimiter({
      ...DEFAULT_RATE_LIMITS,
      perOwnerAccountChange: { capacity: 1, refillPerMinute: 1 },
    });
    const { client } = await harness(confirmer, { rateLimiter });
    const setMode = (mode: string) =>
      call(client, 'roster_set_account_mode', { provider: 'linear', account: 'business', mode });

    expect((await setMode('read-only')).isError).toBe(false);
    const refused = await setMode('ask');
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Too many account changes');
    expect(confirmer.seen).toHaveLength(1);
    expect((await call(client, 'roster_list_accounts', {})).isError).toBe(false);
  });
});

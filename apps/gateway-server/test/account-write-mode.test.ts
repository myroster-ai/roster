/**
 * Per-account write mode.
 *
 * The write prompt names the account, but a person still has to read it, and
 * late in the day people approve what they are shown. `read-only` moves the
 * check to the server: a write to that account is refused before anyone is
 * asked, so a wrong account pick costs a refused call instead of a change.
 *
 * Pinned here:
 *   - new accounts start at `ask`, which behaves exactly as before;
 *   - a read-only account refuses writes WITHOUT prompting and without
 *     reaching the provider, `roster_call` included, while reads still work;
 *   - a change waiting on its approval page is refused if the account became
 *     read-only meanwhile;
 *   - only the person changes the mode: `roster_set_account_mode` is gated.
 */

import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ConnectorRegistry, defineConnector, type UpstreamCaller } from '@roster/connector-sdk';
import { AccountService, ConnectService } from '@roster/accounts';
import { LocalKeyWrapper } from '@roster/vault';
import { FixedClock } from '@roster/core-domain';
import { InMemoryAccountDirectory } from '@roster/testkit';
import { ConnectorRouter } from '../src/connector-router';
import { createRosterServer } from '../src/server';
import type { ApprovalOutcome, WriteConfirmer, WriteRequest } from '../src/write-gate';

const OWNER = '22222222-2222-4222-8222-222222222222';

const connector = defineConnector({
  id: 'fake',
  displayName: 'Fake',
  upstream: { kind: 'http', url: 'https://mcp.fake.test/mcp' },
  tokenLongevity: 'non_expiring',
  secretPatterns: [{ name: 'fake-test', re: /\bfake_[A-Za-z0-9]{8,}/g }],
  tools: [
    { name: 'fake_list', description: 'read', inputSchema: { type: 'object' }, mutates: false },
    {
      name: 'fake_create',
      description: 'write',
      mutates: true,
      inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
    },
  ],
});

/** Records every prompt and answers with a fixed decision. */
class SpyConfirmer implements WriteConfirmer {
  readonly seen: WriteRequest[] = [];
  constructor(private readonly approve: boolean) {}
  async confirm(req: WriteRequest) {
    this.seen.push(req);
    return this.approve ? { approved: true } : { approved: false, reason: 'Declined.' };
  }
}

async function harness() {
  const dir = new InMemoryAccountDirectory();
  const wrapper = new LocalKeyWrapper(Buffer.alloc(32, 5).toString('base64'));
  const clock = new FixedClock(1_000);
  const connect = new ConnectService({ directory: dir, wrapper });
  for (const [alias, id] of [
    ['work', 'acct-work'],
    ['personal', 'acct-personal'],
  ] as const) {
    await connect.connect({
      ownerId: OWNER,
      provider: 'fake',
      alias,
      token: {
        providerAccountId: id,
        accountEmail: `${alias}@example.test`,
        scopes: [],
        accessToken: `fake_${alias}token123`,
        refreshToken: null,
        accessExpiresAt: null,
      },
    });
  }
  const calls: Array<{ tool: string; accessToken: string }> = [];
  const upstream: UpstreamCaller = {
    call: async (r) => {
      calls.push({ tool: r.tool, accessToken: r.accessToken });
      return { content: [{ type: 'text', text: '{"ok":true}' }], isError: false };
    },
  };
  const registry = new ConnectorRegistry();
  registry.register(connector);
  const accounts = new AccountService({ directory: dir, wrapper, clock });
  const router = new ConnectorRouter(registry, accounts, upstream);
  const key = (alias: string) => ({ ownerId: OWNER, provider: 'fake', alias });
  return { accounts, router, calls, key };
}

async function mcpClient(h: Awaited<ReturnType<typeof harness>>, confirmWrite: WriteConfirmer) {
  const server = createRosterServer(
    { ownerId: OWNER, confirmWrite },
    { router: h.router, accounts: h.accounts },
  );
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  return async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    const text = ((res.content ?? []) as Array<{ text?: string }>)[0]?.text ?? '';
    return { text, isError: res.isError === true };
  };
}

const modes = async (accounts: AccountService) =>
  Object.fromEntries((await accounts.listAccounts(OWNER)).map((a) => [a.alias, a.writeMode]));

describe('write mode on the router', () => {
  it('starts every account at "ask", which still prompts', async () => {
    const h = await harness();
    expect(await modes(h.accounts)).toEqual({ personal: 'ask', work: 'ask' });

    const confirmer = new SpyConfirmer(true);
    const res = await h.router.call(
      'fake_create',
      { account: 'work', title: 'x' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(res.isError).toBe(false);
    expect(confirmer.seen).toHaveLength(1);
    expect(h.calls.map((c) => c.tool)).toEqual(['fake_create']);
  });

  it('refuses a write to a read-only account without prompting or reaching the provider', async () => {
    const h = await harness();
    await h.accounts.setWriteMode(h.key('work'), 'read-only');
    const confirmer = new SpyConfirmer(true);

    const res = await h.router.call(
      'fake_create',
      { account: 'work', title: 'x' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );

    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain('Write not performed.');
    expect(res.content[0]?.text).toContain('"work" (fake) is read-only');
    // The whole point: nobody was asked, so nobody could approve it by habit.
    expect(confirmer.seen).toHaveLength(0);
    expect(h.calls).toHaveLength(0);
  });

  it('refuses roster_call on a read-only account too', async () => {
    const h = await harness();
    await h.accounts.setWriteMode(h.key('work'), 'read-only');
    const confirmer = new SpyConfirmer(true);

    const res = await h.router.call(
      'roster_call',
      { provider: 'fake', account: 'work', tool: 'anything_upstream', args: {} },
      { ownerId: OWNER, confirmWrite: confirmer },
    );

    expect(res.isError).toBe(true);
    expect(confirmer.seen).toHaveLength(0);
    expect(h.calls).toHaveLength(0);
  });

  it('still reads from a read-only account', async () => {
    const h = await harness();
    await h.accounts.setWriteMode(h.key('work'), 'read-only');

    const res = await h.router.call('fake_list', { account: 'work' }, { ownerId: OWNER });

    expect(res.isError).toBe(false);
    expect(h.calls.map((c) => c.tool)).toEqual(['fake_list']);
  });

  it('leaves the other accounts of the same app alone', async () => {
    const h = await harness();
    await h.accounts.setWriteMode(h.key('work'), 'read-only');
    const confirmer = new SpyConfirmer(true);

    const res = await h.router.call(
      'fake_create',
      { account: 'personal', title: 'x' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );

    expect(res.isError).toBe(false);
    expect(confirmer.seen.map((r) => r.alias)).toEqual(['personal']);
    expect(h.calls).toEqual([{ tool: 'fake_create', accessToken: 'fake_personaltoken123' }]);
  });

  it('refuses a change waiting on its approval page once the account is read-only', async () => {
    const h = await harness();
    // Stands in for the approval page: keeps the change and says it was sent there.
    let pending: (() => Promise<ApprovalOutcome>) | undefined;
    const toPage: WriteConfirmer = {
      confirm: async (req) => {
        pending = req.perform;
        return { approved: false, reason: 'Waiting for approval on a page.' };
      },
    };
    await h.router.call(
      'fake_create',
      { account: 'work', title: 'x' },
      { ownerId: OWNER, confirmWrite: toPage },
    );
    expect(pending).toBeDefined();

    await h.accounts.setWriteMode(h.key('work'), 'read-only');
    const outcome = await pending!();

    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain('read-only');
    expect(h.calls).toHaveLength(0);
  });
});

describe('a trusted account', () => {
  it('runs its own write tools without a prompt', async () => {
    const h = await harness();
    await h.accounts.setWriteMode(h.key('work'), 'trusted');
    const confirmer = new SpyConfirmer(false);

    const res = await h.router.call(
      'fake_create',
      { account: 'work', title: 'x' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );

    expect(res.isError).toBe(false);
    expect(confirmer.seen).toHaveLength(0);
    expect(h.calls).toEqual([{ tool: 'fake_create', accessToken: 'fake_worktoken123' }]);
  });

  it('still asks before roster_call, which can reach any tool, deletes included', async () => {
    const h = await harness();
    await h.accounts.setWriteMode(h.key('work'), 'trusted');
    const confirmer = new SpyConfirmer(false);

    const res = await h.router.call(
      'roster_call',
      { provider: 'fake', account: 'work', tool: 'delete_everything', args: {} },
      { ownerId: OWNER, confirmWrite: confirmer },
    );

    expect(res.isError).toBe(true);
    expect(confirmer.seen).toHaveLength(1);
    expect(h.calls).toHaveLength(0);
  });

  it('leaves the other accounts asking', async () => {
    const h = await harness();
    await h.accounts.setWriteMode(h.key('work'), 'trusted');
    const confirmer = new SpyConfirmer(false);

    const res = await h.router.call(
      'fake_create',
      { account: 'personal', title: 'x' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );

    expect(res.isError).toBe(true);
    expect(confirmer.seen.map((r) => r.alias)).toEqual(['personal']);
    expect(h.calls).toHaveLength(0);
  });

  it('still refuses an undeclared or missing argument, prompt or not', async () => {
    const h = await harness();
    await h.accounts.setWriteMode(h.key('work'), 'trusted');

    const res = await h.router.call(
      'fake_create',
      { account: 'work', title: 'x', id: 'ISSUE-1' },
      { ownerId: OWNER, confirmWrite: new SpyConfirmer(true) },
    );

    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain('does not take "id"');
    expect(h.calls).toHaveLength(0);
  });
});

describe('roster_set_account_mode', () => {
  it('asks first, names the account, and changes nothing when declined', async () => {
    const h = await harness();
    const confirmer = new SpyConfirmer(false);
    const call = await mcpClient(h, confirmer);

    const res = await call('roster_set_account_mode', {
      provider: 'fake',
      account: 'work',
      mode: 'read-only',
    });

    expect(res.isError).toBe(true);
    expect(confirmer.seen).toHaveLength(1);
    expect(confirmer.seen[0]?.alias).toBe('work');
    expect(confirmer.seen[0]?.accountEmail).toBe('work@example.test');
    expect(confirmer.seen[0]?.impact).toMatch(/WRITE MODE/);
    expect(await modes(h.accounts)).toEqual({ personal: 'ask', work: 'ask' });
  });

  it('sets the mode once approved, and the account list shows it', async () => {
    const h = await harness();
    const call = await mcpClient(h, new SpyConfirmer(true));

    const res = await call('roster_set_account_mode', {
      provider: 'fake',
      account: 'work',
      mode: 'read-only',
    });

    expect(res.isError).toBe(false);
    expect(JSON.parse(res.text)).toMatchObject({
      alias: 'work',
      writeMode: 'read-only',
      previous: 'ask',
    });
    const listed = JSON.parse((await call('roster_list_accounts', {})).text) as Array<{
      alias: string;
      writeMode: string;
    }>;
    expect(listed.find((a) => a.alias === 'work')?.writeMode).toBe('read-only');
  });

  it('asks before turning writes back on, so the model cannot unlock an account alone', async () => {
    const h = await harness();
    await h.accounts.setWriteMode(h.key('work'), 'read-only');
    const confirmer = new SpyConfirmer(false);
    const call = await mcpClient(h, confirmer);

    const res = await call('roster_set_account_mode', {
      provider: 'fake',
      account: 'work',
      mode: 'ask',
    });

    expect(res.isError).toBe(true);
    expect(confirmer.seen).toHaveLength(1);
    expect(await modes(h.accounts)).toEqual({ personal: 'ask', work: 'read-only' });
  });

  it('says plainly in the prompt that trusting means no more prompts, and asks first', async () => {
    const h = await harness();
    const confirmer = new SpyConfirmer(false);
    const call = await mcpClient(h, confirmer);

    const res = await call('roster_set_account_mode', {
      provider: 'fake',
      account: 'work',
      mode: 'trusted',
    });

    expect(res.isError).toBe(true);
    expect(confirmer.seen[0]?.impact).toBe(
      'set the WRITE MODE to TRUSTED, so changes AND DELETES go through WITHOUT ASKING, for',
    );
    expect(await modes(h.accounts)).toEqual({ personal: 'ask', work: 'ask' });
  });

  it('trusts an account once approved, and asks before taking trust away again', async () => {
    const h = await harness();
    const approve = new SpyConfirmer(true);
    const call = await mcpClient(h, approve);

    const set = await call('roster_set_account_mode', {
      provider: 'fake',
      account: 'work',
      mode: 'trusted',
    });
    expect(set.isError).toBe(false);
    expect(JSON.parse(set.text)).toMatchObject({ writeMode: 'trusted', previous: 'ask' });

    // The model cannot quietly widen or keep trust: every mode change asks.
    const decline = new SpyConfirmer(false);
    const again = await mcpClient(h, decline);
    const back = await again('roster_set_account_mode', {
      provider: 'fake',
      account: 'work',
      mode: 'ask',
    });
    expect(back.isError).toBe(true);
    expect(decline.seen[0]?.impact).toBe('set the WRITE MODE back to ASK for');
    expect(await modes(h.accounts)).toEqual({ personal: 'ask', work: 'trusted' });
  });

  it('refuses an unknown mode or account WITHOUT prompting', async () => {
    const h = await harness();
    const confirmer = new SpyConfirmer(true);
    const call = await mcpClient(h, confirmer);

    const badMode = await call('roster_set_account_mode', {
      provider: 'fake',
      account: 'work',
      mode: 'allow',
    });
    expect(badMode.isError).toBe(true);
    expect(badMode.text).toContain('mode must be one of: ask, read-only');

    const unknown = await call('roster_set_account_mode', {
      provider: 'fake',
      account: 'nobody',
      mode: 'read-only',
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('No connected account');

    expect(confirmer.seen).toHaveLength(0);
    expect(await modes(h.accounts)).toEqual({ personal: 'ask', work: 'ask' });
  });
});

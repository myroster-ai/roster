/**
 * The write confirmation gate.
 *
 * `mutates: true` was declared on every write tool and consumed by nothing, so
 * asking the model to create an issue simply created one. These tests pin the
 * behaviours that make the gate worth having:
 *   - reads are untouched,
 *   - writes cannot proceed without an explicit approval,
 *   - the prompt names the ACCOUNT, since acting on the wrong workspace is the
 *     characteristic failure of an alias router,
 *   - and every ambiguous outcome fails CLOSED.
 */

import { describe, it, expect } from 'vitest';
import { ConnectorRegistry, defineConnector, type UpstreamCaller } from '@roster/connector-sdk';
import { AccountService, ConnectService } from '@roster/accounts';
import { LocalKeyWrapper } from '@roster/vault';
import { FixedClock } from '@roster/core-domain';
import { InMemoryAccountDirectory } from '@roster/testkit';
import { ConnectorRouter } from '../src/connector-router';
import {
  DenyWriteConfirmer,
  ElicitWriteConfirmer,
  describeAccount,
  summariseWrite,
  type WriteConfirmer,
  type WriteRequest,
} from '../src/write-gate';

const OWNER = '11111111-1111-4111-8111-111111111111';

const connector = defineConnector({
  id: 'fake',
  displayName: 'Fake',
  upstream: { kind: 'http', url: 'https://mcp.fake.test/mcp' },
  tokenLongevity: 'non_expiring',
  secretPatterns: [{ name: 'fake-test', re: /\bfake_[A-Za-z0-9]{8,}/g }],
  tools: [
    { name: 'fake_list', description: 'read', inputSchema: { type: 'object' } },
    {
      name: 'fake_create',
      description: 'write',
      mutates: true,
      inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
    },
  ],
});

/** Records what it was asked, so tests can assert on the prompt content. */
function recordingConfirmer(decision: { approved: boolean; reason?: string }) {
  const seen: WriteRequest[] = [];
  const confirmer: WriteConfirmer = {
    confirm: async (req) => {
      seen.push(req);
      return decision;
    },
  };
  return { confirmer, seen };
}

async function harness(opts: { accountEmail?: string | null } = {}) {
  const dir = new InMemoryAccountDirectory();
  const wrapper = new LocalKeyWrapper(Buffer.alloc(32, 3).toString('base64'));
  const clock = new FixedClock(1_000);
  await new ConnectService({ directory: dir, wrapper }).connect({
    ownerId: OWNER,
    provider: 'fake',
    alias: 'business',
    token: {
      providerAccountId: 'acct-1',
      accountEmail: opts.accountEmail === undefined ? 'work@example.test' : opts.accountEmail,
      scopes: [],
      accessToken: 'fake_abcdefgh12345678',
      refreshToken: null,
      accessExpiresAt: null,
    },
  });

  const calls: string[] = [];
  const upstream: UpstreamCaller = {
    call: async (r) => {
      calls.push(r.tool);
      return { content: [{ type: 'text', text: '{"ok":true}' }], isError: false };
    },
  };
  const registry = new ConnectorRegistry();
  registry.register(connector);
  const router = new ConnectorRouter(
    registry,
    new AccountService({ directory: dir, wrapper, clock }),
    upstream,
  );
  return { router, calls };
}

describe('write gate', () => {
  it('lets reads through without any confirmation', async () => {
    const { router, calls } = await harness();
    const res = await router.call('fake_list', { account: 'business' }, { ownerId: OWNER });
    expect(res.isError).toBe(false);
    expect(calls).toEqual(['fake_list']);
  });

  it('refuses a write when no confirmer is wired, rather than assuming consent', async () => {
    const { router, calls } = await harness();
    const res = await router.call(
      'fake_create',
      { account: 'business', title: 'x' },
      { ownerId: OWNER },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toMatch(/Write not performed/i);
    // The decisive assertion: nothing reached the provider.
    expect(calls).toEqual([]);
  });

  it('performs the write once approved', async () => {
    const { router, calls } = await harness();
    const { confirmer } = recordingConfirmer({ approved: true });
    const res = await router.call(
      'fake_create',
      { account: 'business', title: 'x' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(res.isError).toBe(false);
    expect(calls).toEqual(['fake_create']);
  });

  it('does not call the provider when the user declines', async () => {
    const { router, calls } = await harness();
    const { confirmer } = recordingConfirmer({ approved: false, reason: 'The user declined.' });
    const res = await router.call(
      'fake_create',
      { account: 'business', title: 'x' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toMatch(/declined/i);
    expect(calls).toEqual([]);
  });

  it('shows the account and the arguments in the confirmation', async () => {
    const { router } = await harness();
    const { confirmer, seen } = recordingConfirmer({ approved: true });
    await router.call(
      'fake_create',
      { account: 'business', title: 'ship it' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    const req = seen[0];
    expect(req?.alias).toBe('business');
    expect(req?.accountEmail).toBe('work@example.test');
    // "create an issue" is not a decision; the title and the workspace are.
    expect(summariseWrite(req as WriteRequest)).toContain('ship it');
    expect(describeAccount(req as WriteRequest)).toBe('business (work@example.test)');
  });

  it('still identifies the account when no email is stored', async () => {
    const { router } = await harness({ accountEmail: null });
    const { confirmer, seen } = recordingConfirmer({ approved: true });
    await router.call(
      'fake_create',
      { account: 'business', title: 'x' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(describeAccount(seen[0] as WriteRequest)).toBe('business');
  });

  it('confirms roster_call even for a read-looking upstream tool', async () => {
    // The escape hatch forwards ANY tool by name, so its safety cannot be judged
    // from what the model claims it is calling.
    const { router, calls } = await harness();
    const res = await router.call(
      'roster_call',
      { provider: 'fake', account: 'business', tool: 'delete_everything' },
      { ownerId: OWNER },
    );
    expect(res.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it('refuses before prompting when the alias is unknown', async () => {
    const { router } = await harness();
    const { confirmer, seen } = recordingConfirmer({ approved: true });
    const res = await router.call(
      'fake_create',
      { account: 'nope', title: 'x' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(res.isError).toBe(true);
    // Never bother the user about an account that does not exist.
    expect(seen).toEqual([]);
  });

  it('does not leak the token into a refusal message', async () => {
    const { router } = await harness();
    const res = await router.call(
      'fake_create',
      { account: 'business', title: 'x' },
      { ownerId: OWNER, confirmWrite: new DenyWriteConfirmer() },
    );
    expect(res.content[0]?.text).not.toContain('fake_abcdefgh12345678');
  });

  it('truncates a long argument so it cannot bury the account name', () => {
    const req: WriteRequest = {
      provider: 'fake',
      alias: 'business',
      accountEmail: 'work@example.test',
      tool: 'fake_create',
      args: { description: 'x'.repeat(500) },
    };
    const summary = summariseWrite(req);
    expect(summary).toContain('business (work@example.test)');
    expect(summary.length).toBeLessThan(300);
  });
});

describe('ElicitWriteConfirmer — the prompt a real client renders', () => {
  /**
   * These were missing entirely: every test above uses a FAKE confirmer, so the
   * elicitation call itself had no coverage. The consequence reached a real
   * client. The schema requested a REQUIRED boolean as well as accept/decline,
   * Claude Code rendered it as a checkbox, and pressing Accept did nothing but
   * report "This field is required" — the write gate looked broken, which is
   * how a safety feature ends up switched off.
   */
  const REQ: WriteRequest = {
    tool: 'linear_create_comment',
    alias: 'work',
    provider: 'linear',
    accountEmail: 'ada@example.com',
    args: { issueId: 'ENG-123', body: 'test' },
  };

  function fakeServer(action: string, opts: { elicitation?: boolean } = {}) {
    const calls: { message: string; requestedSchema: Record<string, unknown> }[] = [];
    const server = {
      getClientCapabilities: () => (opts.elicitation === false ? {} : { elicitation: {} }),
      elicitInput: (params: { message: string; requestedSchema: Record<string, unknown> }) => {
        calls.push(params);
        return Promise.resolve({ action });
      },
    };
    return {
      server: server as unknown as ConstructorParameters<typeof ElicitWriteConfirmer>[0],
      calls,
    };
  }

  it('asks for NO input, so Accept alone can complete it', async () => {
    // The defect in one assertion: any required field makes the prompt
    // unacceptable until the user also toggles a control they cannot see the
    // point of.
    const { server, calls } = fakeServer('accept');
    await new ElicitWriteConfirmer(server).confirm(REQ);
    const schema = calls[0]?.requestedSchema as { required?: unknown; properties?: object };
    expect(schema.required).toBeUndefined();
    expect(Object.keys(schema.properties ?? {})).toHaveLength(0);
  });

  it('treats accept as approval, with no content at all', async () => {
    // A client that requests no fields returns no content. Requiring one would
    // refuse every genuine approval.
    const { server } = fakeServer('accept');
    expect(await new ElicitWriteConfirmer(server).confirm(REQ)).toEqual({ approved: true });
  });

  it('still names the account, the tool and the arguments in the message', async () => {
    // With no schema fields, the message is the ONLY thing the user reads
    // before approving. It has to carry everything.
    const { server, calls } = fakeServer('accept');
    await new ElicitWriteConfirmer(server).confirm(REQ);
    const msg = calls[0]?.message ?? '';
    expect(msg).toContain('WRITE');
    expect(msg).toContain('work');
    expect(msg).toContain('ada@example.com');
    expect(msg).toContain('linear_create_comment');
    expect(msg).toContain('ENG-123');
  });

  it('renders the default headline as one sentence', async () => {
    const { server, calls } = fakeServer('accept');
    await new ElicitWriteConfirmer(server).confirm(REQ);
    expect(calls[0]?.message).toContain(
      'Roster is about to perform a WRITE on work (ada@example.com).',
    );
  });

  it('renders a custom impact as one sentence, not "to on"', async () => {
    // The assertions above all pass on a garbled headline: every one of them
    // is a substring check, and REQ carries no `impact`, so the custom branch
    // of the template had NO coverage. It shipped as "…access to on work
    // (ada@example.com)" — the template appended its own " on " to a
    // phrase that already ended in a preposition. Asserting the whole sentence
    // is the point; a `toContain('DISCONNECT')` here would not have caught it.
    const { server, calls } = fakeServer('accept');
    await new ElicitWriteConfirmer(server).confirm({
      ...REQ,
      impact: "DISCONNECT and revoke Roster's access to",
    });
    expect(calls[0]?.message).toContain(
      "Roster is about to DISCONNECT and revoke Roster's access to work (ada@example.com).",
    );
  });

  it('fails closed on decline, cancel, and an unrecognised action', async () => {
    for (const action of ['decline', 'cancel', 'something-new']) {
      const { server } = fakeServer(action);
      const decision = await new ElicitWriteConfirmer(server).confirm(REQ);
      expect(decision.approved, `action=${action}`).toBe(false);
    }
  });

  it('refuses a client that cannot show a prompt', async () => {
    const { server, calls } = fakeServer('accept', { elicitation: false });
    const decision = await new ElicitWriteConfirmer(server).confirm(REQ);
    expect(decision.approved).toBe(false);
    // And does not silently ask anyway.
    expect(calls).toHaveLength(0);
  });

  it('fails closed when elicitation throws', async () => {
    const server = {
      getClientCapabilities: () => ({ elicitation: {} }),
      elicitInput: () => Promise.reject(new Error('transport gone')),
    } as unknown as ConstructorParameters<typeof ElicitWriteConfirmer>[0];
    expect((await new ElicitWriteConfirmer(server).confirm(REQ)).approved).toBe(false);
  });
});

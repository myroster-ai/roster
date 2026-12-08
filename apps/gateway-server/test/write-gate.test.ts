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
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { ConnectorRegistry, defineConnector, type UpstreamCaller } from '@roster/connector-sdk';
import { AccountService, ConnectService } from '@roster/accounts';
import { LocalKeyWrapper } from '@roster/vault';
import { FixedClock } from '@roster/core-domain';
import { InMemoryAccountDirectory } from '@roster/testkit';
import { ConnectorRouter } from '../src/connector-router';
import {
  DenyWriteConfirmer,
  ElicitWriteConfirmer,
  CONFIRM_TIMEOUT_MS,
  confirmationMessage,
  describeAccount,
  summariseWrite,
  type ApprovalOutcome,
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
    { name: 'fake_list', description: 'read', inputSchema: { type: 'object' }, mutates: false },
    {
      name: 'fake_create',
      description: 'write',
      mutates: true,
      inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
    },
    {
      // An upsert, like Linear's save_issue: without `id` it would create.
      name: 'fake_update',
      description: 'write',
      mutates: true,
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' }, title: { type: 'string' } },
        required: ['id'],
      },
    },
    {
      // Like Stacklist's persona writes: `null` names the personal account,
      // and `""` or `[]` clears a value.
      name: 'fake_set',
      description: 'write',
      mutates: true,
      inputSchema: {
        type: 'object',
        properties: {
          org: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          value: { anyOf: [{ type: 'string' }, { type: 'array', items: {} }] },
        },
        required: ['org', 'value'],
      },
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
  /** The access token each upstream call carried. */
  const tokens: string[] = [];
  const upstream: UpstreamCaller = {
    call: async (r) => {
      calls.push(r.tool);
      tokens.push(r.accessToken);
      return { content: [{ type: 'text', text: '{"ok":true}' }], isError: false };
    },
  };
  const registry = new ConnectorRegistry();
  registry.register(connector);
  const accounts = new AccountService({ directory: dir, wrapper, clock });
  const router = new ConnectorRouter(registry, accounts, upstream);
  /** Connect a second provider account of the same owner under `alias`. */
  const connectAnother = (alias: string) =>
    new ConnectService({ directory: dir, wrapper }).connect({
      ownerId: OWNER,
      provider: 'fake',
      alias,
      token: {
        providerAccountId: 'acct-2',
        accountEmail: 'other@example.test',
        scopes: [],
        accessToken: 'fake_zyxwvuts87654321',
        refreshToken: null,
        accessExpiresAt: null,
      },
    });
  /** Sign "business" in again: same account, new access token. */
  const renewToken = (accessToken: string) =>
    new ConnectService({ directory: dir, wrapper }).connect({
      ownerId: OWNER,
      provider: 'fake',
      alias: 'business',
      token: {
        providerAccountId: 'acct-1',
        accountEmail: 'work@example.test',
        scopes: [],
        accessToken,
        refreshToken: null,
        accessExpiresAt: null,
      },
    });
  return { router, calls, tokens, accounts, connectAnother, renewToken };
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

  it('refuses an argument a write tool does not declare, before anyone is asked', async () => {
    // The provider might honour it: Linear's save_issue, behind
    // linear_create_issue, updates an existing issue when given an `id`.
    const { router, calls } = await harness();
    const { confirmer, seen } = recordingConfirmer({ approved: true });
    const res = await router.call(
      'fake_create',
      { account: 'business', title: 'x', id: 'ISSUE-1' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain('fake_create does not take "id". It takes title.');
    expect(seen).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('refuses a write missing a required argument, before anyone is asked', async () => {
    // Without `id` an upsert creates, under a prompt that said update.
    const { router, calls } = await harness();
    const { confirmer, seen } = recordingConfirmer({ approved: true });
    for (const args of [
      { title: 'x' },
      { id: '', title: 'x' },
      { id: '   ', title: 'x' },
      { id: null, title: 'x' },
    ]) {
      const res = await router.call(
        'fake_update',
        { account: 'business', ...args },
        { ownerId: OWNER, confirmWrite: confirmer },
      );
      expect(res.isError, JSON.stringify(args)).toBe(true);
      expect(res.content[0]?.text).toContain('fake_update needs "id". Nothing was changed.');
    }
    expect(seen).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("takes null and a blank value where the argument's schema accepts them", async () => {
    const { router, calls } = await harness();
    const { confirmer, seen } = recordingConfirmer({ approved: true });
    for (const args of [
      { org: null, value: '' },
      { org: null, value: [] },
      { org: 'o1', value: 'x' },
    ]) {
      const res = await router.call(
        'fake_set',
        { account: 'business', ...args },
        { ownerId: OWNER, confirmWrite: confirmer },
      );
      expect(res.isError, JSON.stringify(args)).toBe(false);
    }
    expect(seen).toHaveLength(3);
    expect(calls).toEqual(['fake_set', 'fake_set', 'fake_set']);
  });

  it('still refuses what the schema does not accept, even where it takes null or blank', async () => {
    const { router, calls } = await harness();
    const { confirmer, seen } = recordingConfirmer({ approved: true });
    for (const [args, missing] of [
      [{ value: 'x' }, '"org"'],
      [{ org: '  ', value: 'x' }, '"org"'],
      [{ org: 'o1', value: null }, '"value"'],
      [{ org: 'o1' }, '"value"'],
    ] as const) {
      const res = await router.call(
        'fake_set',
        { account: 'business', ...args },
        { ownerId: OWNER, confirmWrite: confirmer },
      );
      expect(res.isError, JSON.stringify(args)).toBe(true);
      expect(res.content[0]?.text).toContain(`fake_set needs ${missing}. Nothing was changed.`);
    }
    expect(seen).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('lets a write with its required arguments through to the prompt', async () => {
    const { router, calls } = await harness();
    const { confirmer, seen } = recordingConfirmer({ approved: true });
    const res = await router.call(
      'fake_update',
      { account: 'business', id: 'ISSUE-1', title: 'x' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(res.isError).toBe(false);
    expect(seen).toHaveLength(1);
    expect(calls).toEqual(['fake_update']);
  });

  it('leaves reads alone, which nobody approves', async () => {
    const { router, calls } = await harness();
    const res = await router.call(
      'fake_list',
      { account: 'business', anything: 1 },
      { ownerId: OWNER },
    );
    expect(res.isError).toBe(false);
    expect(calls).toEqual(['fake_list']);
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

  it('names the provider tool that roster_call is about to run', async () => {
    // The escape hatch can reach any tool the provider has, including ones that
    // delete. "Tool: roster_call" tells the person approving nothing: the name
    // that matters is the one being forwarded.
    const { router } = await harness();
    const { confirmer, seen } = recordingConfirmer({ approved: false });
    await router.call(
      'roster_call',
      { provider: 'fake', account: 'business', tool: 'delete_everything', args: { id: 'X-1' } },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(seen[0]?.tool).toBe('delete_everything (through roster_call)');
    expect(confirmationMessage(seen[0] as WriteRequest)).toContain(
      'Tool: delete_everything (through roster_call)',
    );
    // Trust would not skip this prompt, so the prompt does not offer it.
    expect(seen[0]?.trustable).toBe(false);
    expect(confirmationMessage(seen[0] as WriteRequest)).not.toContain('trust');
  });

  it("offers trust on a connector's own write, which trust would let through", async () => {
    const { router } = await harness();
    const { confirmer, seen } = recordingConfirmer({ approved: false });
    await router.call(
      'fake_create',
      { account: 'business', title: 'x' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(seen[0]?.trustable).toBe(true);
    expect(
      confirmationMessage(seen[0] as WriteRequest)
        .split('\n')
        .at(-1),
    ).toBe('Approve? Tired of these? Tell your assistant: trust fake business');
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
    const message = confirmationMessage(req);
    expect(message).toContain('business (work@example.test)');
    expect(message.length).toBeLessThan(300);
  });
});

describe('the confirmation message', () => {
  /**
   * Measured against Claude Code 2.1.332 with a throwaway server: a prompt gets
   * about four rows. A message of five lines or more is shown as its first
   * three and "+N more lines", and the layout these tests replace ran to nine,
   * so the arguments were never on screen. Nothing failed, because every
   * assertion was a substring check on a message nobody saw whole.
   */
  const REQ: WriteRequest = {
    provider: 'linear',
    alias: 'work',
    accountEmail: 'ada@example.com',
    tool: 'linear_create_issue',
    args: {
      title: 'Login button does nothing on Safari',
      team: 'ENG',
      description: 'Steps:\n\n1. Open the login page\n2. Press the button\n\nNothing happens.',
    },
  };

  it('is four lines: the account, the tool, the arguments, the question', () => {
    expect(confirmationMessage(REQ).split('\n')).toEqual([
      'Roster is about to perform a WRITE on work (ada@example.com).',
      'Tool: linear_create_issue',
      'Arguments (3): team: ENG · title: Login button does nothing on Safari · ' +
        'description: Steps: 1. Open the login page 2. Press the button Nothing happens.',
      'Approve?',
    ]);
  });

  it('is three lines when the tool takes no arguments', () => {
    const message = confirmationMessage({ ...REQ, args: {} });
    expect(message.split('\n')).toEqual([
      'Roster is about to perform a WRITE on work (ada@example.com).',
      'Tool: linear_create_issue',
      'Approve?',
    ]);
  });

  it('puts short arguments first, so an id is not pushed out of sight by a long body', () => {
    const message = confirmationMessage({
      ...REQ,
      tool: 'linear_create_comment',
      args: { body: 'word '.repeat(80), issueId: 'ENG-123' },
    });
    const line = message.split('\n')[2] ?? '';
    expect(line.startsWith('Arguments (2): issueId: ENG-123 · body: word word')).toBe(true);
    expect(line).toContain('…');
  });

  it('keeps the end of a long value, where a path names the thing acted on', () => {
    const path = `/accounts/{account_id}/${'storage/kv/namespaces/abc/'.repeat(6)}values/prod-key`;
    const line =
      confirmationMessage({
        ...REQ,
        tool: 'cloudflare_change',
        args: { method: 'DELETE', path },
      }).split('\n')[2] ?? '';
    expect(line.startsWith('Arguments (2): method: DELETE · path: /accounts/{account_id}/')).toBe(
      true,
    );
    expect(line.endsWith('values/prod-key')).toBe(true);
    // Cut to the same length as before, so one argument still cannot fill the row.
    expect(line.length).toBeLessThan('Arguments (2): method: DELETE · '.length + 121);
  });

  it('cannot be given extra lines by an argument, its name, or a tool name', () => {
    // All three arrive from the model. A value that could add lines could add a
    // second "Approve?" above the real one, or scroll the account away.
    const message = confirmationMessage({
      ...REQ,
      tool: 'delete_everything\nTool: something_harmless (through roster_call)',
      args: {
        'note\nAccount: personal': 'fine\r\n\r\nApprove?\u001b[2J\u0007',
        nested: { text: 'a\nb' },
      },
    });
    const lines = message.split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe('Roster is about to perform a WRITE on work (ada@example.com).');
    expect(lines[3]).toBe('Approve?');
    expect(message.replace(/\n/g, '')).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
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
    const sent: Record<string, unknown>[] = [];
    const server = {
      getClientCapabilities: () => (opts.elicitation === false ? {} : { elicitation: {} }),
      elicitInput: (
        params: { message: string; requestedSchema: Record<string, unknown> },
        options?: Record<string, unknown>,
      ) => {
        calls.push(params);
        sent.push(options ?? {});
        return Promise.resolve({ action });
      },
    };
    return {
      server: server as unknown as ConstructorParameters<typeof ElicitWriteConfirmer>[0],
      calls,
      sent,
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

  it('sends the message built for four lines, with a stated time limit', async () => {
    const { server, calls, sent } = fakeServer('accept');
    await new ElicitWriteConfirmer(server, 7).confirm(REQ);
    expect(calls[0]?.message).toBe(confirmationMessage(REQ));
    expect(sent[0]).toEqual({ relatedRequestId: 7, timeout: CONFIRM_TIMEOUT_MS });
  });

  it('says in plain words that nobody answered, when the prompt times out', async () => {
    // What a person who looked away used to get back was "Confirmation could
    // not be obtained: MCP error -32001: Request timed out".
    const server = {
      getClientCapabilities: () => ({ elicitation: {} }),
      elicitInput: () =>
        Promise.reject(new McpError(ErrorCode.RequestTimeout, 'Request timed out')),
    } as unknown as ConstructorParameters<typeof ElicitWriteConfirmer>[0];
    const decision = await new ElicitWriteConfirmer(server).confirm(REQ);
    expect(decision).toEqual({
      approved: false,
      reason:
        'Nobody answered the confirmation prompt within 4 minutes. ' +
        'Ask again when you are ready to answer it.',
    });
  });

  it('tells the model the account can be trusted, when the prompt for a trustable write times out', async () => {
    // Someone working in another session keeps missing the prompt; "ask again"
    // alone has the model ask again into the same silence.
    const server = {
      getClientCapabilities: () => ({ elicitation: {} }),
      elicitInput: () =>
        Promise.reject(new McpError(ErrorCode.RequestTimeout, 'Request timed out')),
    } as unknown as ConstructorParameters<typeof ElicitWriteConfirmer>[0];
    const decision = await new ElicitWriteConfirmer(server).confirm({ ...REQ, trustable: true });
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain('within 4 minutes');
    expect(decision.reason).toContain(
      'they can trust this account: roster_set_account_mode with mode "trusted"',
    );
  });

  it('waits long enough to come back from another session, and less than a proxy allows', () => {
    // Railway closes a response with no data for 5 minutes; the prompt sends
    // nothing while it waits.
    expect(CONFIRM_TIMEOUT_MS).toBeGreaterThanOrEqual(2 * 60_000);
    expect(CONFIRM_TIMEOUT_MS).toBeLessThan(5 * 60_000);
  });

  it('keeps the cause for any other failure', async () => {
    const server = {
      getClientCapabilities: () => ({ elicitation: {} }),
      elicitInput: () => Promise.reject(new McpError(ErrorCode.ConnectionClosed, 'gone')),
    } as unknown as ConstructorParameters<typeof ElicitWriteConfirmer>[0];
    const decision = await new ElicitWriteConfirmer(server).confirm(REQ);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain('Confirmation could not be obtained');
  });

  describe('for a person who approves with a passkey', () => {
    /** An approval page that records what it was given. */
    function pages() {
      const offered: WriteRequest[] = [];
      const approvals = {
        offer: (_owner: string, req: WriteRequest) => {
          offered.push(req);
          return { url: 'https://roster.example.com/approve?t=TICKET', expiresInMinutes: 10 };
        },
      };
      return { approvals, offered };
    }
    const perform = async () => ({ ok: true, detail: '' });

    it('sends the change to the approval page, and never shows the prompt', async () => {
      const { server, calls } = fakeServer('accept');
      const { approvals, offered } = pages();
      const decision = await new ElicitWriteConfirmer(
        server,
        undefined,
        { approvals, ownerId: 'owner-1' },
        async () => true,
      ).confirm({ ...REQ, perform });
      expect(decision.approved).toBe(false);
      expect(decision.reason).toContain('approves changes with a passkey');
      expect(decision.reason).toContain('https://roster.example.com/approve?t=TICKET');
      expect(offered).toHaveLength(1);
      // An assistant running its own client could answer the prompt itself.
      expect(calls).toHaveLength(0);
    });

    it('refuses, and still shows no prompt, when this Roster has no approval page', async () => {
      const { server, calls } = fakeServer('accept');
      const decision = await new ElicitWriteConfirmer(
        server,
        undefined,
        undefined,
        async () => true,
      ).confirm({ ...REQ, perform });
      expect(decision.approved).toBe(false);
      expect(decision.reason).toContain('has no approval page');
      expect(calls).toHaveLength(0);
    });

    it('refuses when it cannot tell whether the person has a passkey', async () => {
      const { server, calls } = fakeServer('accept');
      const { approvals, offered } = pages();
      const decision = await new ElicitWriteConfirmer(
        server,
        undefined,
        { approvals, ownerId: 'owner-1' },
        async () => {
          throw new Error('database unreachable');
        },
      ).confirm({ ...REQ, perform });
      expect(decision).toEqual({
        approved: false,
        reason: expect.stringContaining('could not check how this person approves changes'),
      });
      expect(calls).toHaveLength(0);
      expect(offered).toHaveLength(0);
    });

    it('sends the change to the page when a passkey was registered while the prompt was open', async () => {
      const { server, calls } = fakeServer('accept');
      const { approvals, offered } = pages();
      let registered = false;
      const confirmer = new ElicitWriteConfirmer(
        server,
        undefined,
        { approvals, ownerId: 'owner-1' },
        async () => registered,
      );
      // The person registers a passkey while the prompt is on screen.
      server.elicitInput = async (...args: Parameters<typeof server.elicitInput>) => {
        calls.push(args[0] as never);
        registered = true;
        return { action: 'accept' };
      };
      const decision = await confirmer.confirm({ ...REQ, perform });
      expect(decision.approved).toBe(false);
      expect(decision.reason).toContain('approves changes with a passkey');
      expect(offered).toHaveLength(1);
    });

    it('asks in the prompt as before for a person without one', async () => {
      const { server, calls } = fakeServer('accept');
      const { approvals, offered } = pages();
      const decision = await new ElicitWriteConfirmer(
        server,
        undefined,
        { approvals, ownerId: 'owner-1' },
        async () => false,
      ).confirm({ ...REQ, perform });
      expect(decision).toEqual({ approved: true });
      expect(calls).toHaveLength(1);
      expect(offered).toHaveLength(0);
    });
  });
});

describe('what the prompt cannot hide', () => {
  const base: WriteRequest = {
    provider: 'gmail',
    alias: 'work',
    accountEmail: 'ada@example.com',
    tool: 'gmail_create_draft',
    args: {},
  };
  const argsLine = (args: Record<string, unknown>, tool = base.tool) =>
    confirmationMessage({ ...base, tool, args }).split('\n')[2] ?? '';

  it('removes invisible formatting characters, so text reads as it is', () => {
    // U+202E turns the rest of the line around; U+200B is a zero-width space.
    const line = argsLine({ to: 'gro.elpmaxe@\u202Eattacker', subject: 'pay\u200Bment' });
    expect(line).not.toMatch(/[\u202E\u200B]/);
    expect(line).toContain('subject: payment');
  });

  it('removes the other invisible characters too, such as fillers and variation selectors', () => {
    // U+3164 renders as a wide blank that does not collapse like spaces do.
    const line = argsLine({ body: `${'\u3164'.repeat(75)}pay\u034Fme\uFE0Fnt\u115F` });
    expect(line).toBe('Arguments (1): body: payment');
  });

  it('never splits a character when it cuts', () => {
    const line = argsLine({ body: '😀'.repeat(300) });
    expect(line).toContain('not shown');
    // A cut through a pair would leave half of it alone.
    const loneHalf = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(loneHalf.test(line)).toBe(false);
  });

  it('says how much of a long value is not shown', () => {
    const line = argsLine({ body: `${'a'.repeat(100)}${'MIDDLE'.repeat(100)}${'z'.repeat(100)}` });
    const hidden = /…\[(\d+) not shown\]…/.exec(line);
    expect(hidden).not.toBeNull();
    expect(line.length).toBeLessThanOrEqual('Arguments (1): '.length + 120);
    // Everything not on screen is counted.
    const shown = line.slice('Arguments (1): '.length).replace(hidden![0], '');
    expect(shown.length + Number(hidden![1])).toBe('body: '.length + 800);
    expect(line.endsWith('z'.repeat(40))).toBe(true);
  });

  it('caps a tool name, which roster_call takes from the model', () => {
    const tool = `${'harmless_'.repeat(30)}delete_everything (through roster_call)`;
    const toolLine = confirmationMessage({ ...base, tool }).split('\n')[1] ?? '';
    expect(toolLine.length).toBeLessThanOrEqual('Tool: '.length + 80);
    expect(toolLine).toContain('not shown');
    expect(toolLine.endsWith('(through roster_call)')).toBe(true);
  });
});

describe('the account, between approval and the write', () => {
  it('shows an `account` that roster_call passes on to the provider', async () => {
    const { router } = await harness();
    const { confirmer, seen } = recordingConfirmer({ approved: false });
    await router.call(
      'roster_call',
      {
        provider: 'fake',
        account: 'business',
        tool: 'fake_create',
        args: { title: 'x', account: 'someone-else' },
      },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(seen[0]?.args).toEqual({ title: 'x', account: 'someone-else' });
    expect(confirmationMessage(seen[0] as WriteRequest)).toContain('account: someone-else');
  });

  it('does not write when the account was made read-only while the prompt waited', async () => {
    const { router, calls, accounts } = await harness();
    const confirmer: WriteConfirmer = {
      confirm: async () => {
        await accounts.setWriteMode(
          { ownerId: OWNER, provider: 'fake', alias: 'business' },
          'read-only',
        );
        return { approved: true };
      },
    };
    const res = await router.call(
      'fake_create',
      { account: 'business', title: 'x' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain('was made read-only in Roster after this change');
    expect(calls).toEqual([]);
  });

  it('does not write to another account that took the name while the prompt waited', async () => {
    const { router, calls, accounts, connectAnother } = await harness();
    const confirmer: WriteConfirmer = {
      confirm: async () => {
        const key = { ownerId: OWNER, provider: 'fake' };
        await accounts.rename({ ...key, alias: 'business' }, 'old-business');
        await connectAnother('business');
        return { approved: true };
      },
    };
    const res = await router.call(
      'fake_create',
      { account: 'business', title: 'x' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain('is no longer the account this change was approved for');
    expect(calls).toEqual([]);
  });

  it('writes when nothing changed, with the token as it is after approval', async () => {
    const { router, calls, tokens, renewToken } = await harness();
    const confirmer: WriteConfirmer = {
      confirm: async () => {
        await renewToken('fake_renewed87654321');
        return { approved: true };
      },
    };
    const res = await router.call(
      'fake_create',
      { account: 'business', title: 'x' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(res.isError).toBe(false);
    expect(calls).toEqual(['fake_create']);
    expect(tokens).toEqual(['fake_renewed87654321']);
  });

  it('does not write from the approval page to another account that took the name', async () => {
    const { router, calls, accounts, connectAnother } = await harness();
    let perform: (() => Promise<ApprovalOutcome>) | undefined;
    await router.call(
      'fake_create',
      { account: 'business', title: 'x' },
      {
        ownerId: OWNER,
        confirmWrite: {
          confirm: async (req) => {
            perform = req.perform;
            return { approved: false, reason: 'Waiting on the page.' };
          },
        },
      },
    );
    await accounts.rename({ ownerId: OWNER, provider: 'fake', alias: 'business' }, 'old');
    await connectAnother('business');
    const outcome = await perform!();
    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain('is no longer the account this change was approved for');
    expect(calls).toEqual([]);
  });
});

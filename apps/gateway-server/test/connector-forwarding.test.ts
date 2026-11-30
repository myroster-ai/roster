import { describe, it, expect } from 'vitest';
import { FakeUpstream } from '@roster/testkit';
import { scanForSecrets } from '@roster/redaction';
import { makeHarness, connectClient, callText, AUTO_APPROVE, type CallText } from './harness';

const OWNER = 'owner_1';

function nonExpiring(accessToken: string, providerAccountId: string) {
  return {
    providerAccountId,
    accountEmail: null,
    scopes: ['read'],
    refreshToken: null,
    accessExpiresAt: null,
    accessToken,
  };
}

describe('connector forwarding (through the MCP server)', () => {
  it('advertises curated linear tools + roster_call alongside management tools', async () => {
    const h = makeHarness();
    const client = await connectClient(
      OWNER,
      h.accounts,
      h.registry,
      new FakeUpstream(),
      AUTO_APPROVE,
    );
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('roster_list_accounts');
    expect(names).toContain('linear_list_issues');
    expect(names).toContain('linear_create_issue');
    expect(names).toContain('roster_call');
  });

  it('injects an account param into each forwarded tool schema', async () => {
    const h = makeHarness();
    const client = await connectClient(
      OWNER,
      h.accounts,
      h.registry,
      new FakeUpstream(),
      AUTO_APPROVE,
    );
    const tool = (await client.listTools()).tools.find((t) => t.name === 'linear_list_issues')!;
    const schema = tool.inputSchema as { properties: Record<string, unknown>; required: string[] };
    expect(schema.properties).toHaveProperty('account');
    expect(schema.required).toContain('account');
  });

  it('forwards the mapped upstream tool, strips account, and injects the owner-scoped token', async () => {
    const h = makeHarness();
    await h.connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'business',
      token: nonExpiring('the-business-access-token', 'lin-biz'),
    });
    const upstream = new FakeUpstream();
    const client = await connectClient(OWNER, h.accounts, h.registry, upstream, AUTO_APPROVE);

    const res = await callText(client, 'linear_list_issues', { account: 'business', team: 'ENG' });
    expect(res.isError).toBe(false);

    expect(upstream.calls).toHaveLength(1);
    const call = upstream.lastCall()!;
    expect(call.tool).toBe('list_issues'); // Roster name mapped to upstream name
    expect(call.accessToken).toBe('the-business-access-token');
    expect(call.args).toEqual({ team: 'ENG' }); // account stripped, rest preserved
    expect(call.args).not.toHaveProperty('account');
  });

  it('returns an error result (no upstream call) when account is missing', async () => {
    const h = makeHarness();
    const upstream = new FakeUpstream();
    const client = await connectClient(OWNER, h.accounts, h.registry, upstream, AUTO_APPROVE);
    const res = await callText(client, 'linear_list_issues', { team: 'ENG' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/account/i);
    expect(upstream.calls).toHaveLength(0);
  });

  it('returns an error result (no upstream call) for an unknown alias', async () => {
    const h = makeHarness();
    const upstream = new FakeUpstream();
    const client = await connectClient(OWNER, h.accounts, h.registry, upstream, AUTO_APPROVE);
    const res = await callText(client, 'linear_list_issues', { account: 'ghost' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/no connected/i);
    expect(upstream.calls).toHaveLength(0);
  });

  it("will not act on another owner's account, and never touches the upstream", async () => {
    const h = makeHarness();
    await h.connect.connect({
      ownerId: 'someone_else',
      provider: 'linear',
      alias: 'business',
      token: nonExpiring('victim-token', 'lin-victim'),
    });
    const upstream = new FakeUpstream();
    const attacker = await connectClient(OWNER, h.accounts, h.registry, upstream, AUTO_APPROVE);
    const res = await callText(attacker, 'linear_list_issues', { account: 'business' });
    expect(res.isError).toBe(true);
    expect(upstream.calls).toHaveLength(0); // victim token never resolved or forwarded
  });

  it('roster_call reaches long-tail upstream tools with the right token', async () => {
    const h = makeHarness();
    await h.connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'business',
      token: nonExpiring('biz-token', 'lin-biz'),
    });
    const upstream = new FakeUpstream();
    const client = await connectClient(OWNER, h.accounts, h.registry, upstream, AUTO_APPROVE);
    const res = await callText(client, 'roster_call', {
      provider: 'linear',
      account: 'business',
      tool: 'search_issues', // not in the curated set
      args: { query: 'bug' },
    });
    expect(res.isError).toBe(false);
    const call = upstream.lastCall()!;
    expect(call.tool).toBe('search_issues');
    expect(call.args).toEqual({ query: 'bug' });
    expect(call.accessToken).toBe('biz-token');
  });

  it('roster_call also accepts a Roster-facing name and remaps it to the upstream name', async () => {
    const h = makeHarness();
    await h.connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'business',
      token: nonExpiring('biz-token', 'lin-biz'),
    });
    const upstream = new FakeUpstream();
    const client = await connectClient(OWNER, h.accounts, h.registry, upstream, AUTO_APPROVE);
    const res = await callText(client, 'roster_call', {
      provider: 'linear',
      account: 'business',
      tool: 'linear_list_issues', // Roster-facing name, not the upstream name
      args: { team: 'ENG' },
    });
    expect(res.isError).toBe(false);
    expect(upstream.lastCall()!.tool).toBe('list_issues'); // remapped
  });

  it('roster_call with an unknown provider is a safe error', async () => {
    const h = makeHarness();
    const upstream = new FakeUpstream();
    const client = await connectClient(OWNER, h.accounts, h.registry, upstream, AUTO_APPROVE);
    const res = await callText(client, 'roster_call', {
      provider: 'not_a_provider',
      account: 'business',
      tool: 'x',
    });
    expect(res.isError).toBe(true);
    expect(upstream.calls).toHaveLength(0);
  });

  it('propagates an upstream tool error as isError', async () => {
    const h = makeHarness();
    await h.connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'business',
      token: nonExpiring('biz-token', 'lin-biz'),
    });
    const upstream = new FakeUpstream({ failWith: 'rate limited' });
    const client = await connectClient(OWNER, h.accounts, h.registry, upstream, AUTO_APPROVE);
    const res = await callText(client, 'linear_list_issues', { account: 'business' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/rate limited/);
  });

  it('redacts a token that a naive upstream reflects back in its result', async () => {
    const h = makeHarness();
    const leakyToken = 'lin_oauth_abcdef0123456789XYZ'; // >16 chars → bearer-shaped
    await h.connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'business',
      token: nonExpiring(leakyToken, 'lin-biz'),
    });
    const upstream = new FakeUpstream({ leakToken: true });
    const client = await connectClient(OWNER, h.accounts, h.registry, upstream, AUTO_APPROVE);
    const res: CallText = await callText(client, 'linear_list_issues', { account: 'business' });

    // The upstream DID receive the real token...
    expect(upstream.lastCall()!.accessToken).toBe(leakyToken);
    // ...but it never survives into what the model sees.
    expect(res.text).not.toContain(leakyToken);
    expect(res.text).toContain('[REDACTED]');
    expect(scanForSecrets(res.text)).toEqual([]);
  });

  it('redacts a BARE token (no Bearer prefix) that the scanner cannot shape-match', async () => {
    const h = makeHarness();
    // A Linear-shaped token matches none of the secret patterns on its own.
    const bareToken = 'lin_api_9f8e7d6c5b4a3210zzz';
    await h.connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'business',
      token: nonExpiring(bareToken, 'lin-biz'),
    });
    // Sanity: pattern-based scan alone would NOT catch this token.
    expect(scanForSecrets(`token ${bareToken}`)).toEqual([]);

    const upstream = new FakeUpstream({ leakRawToken: true });
    const client = await connectClient(OWNER, h.accounts, h.registry, upstream, AUTO_APPROVE);
    const res = await callText(client, 'linear_list_issues', { account: 'business' });

    expect(upstream.lastCall()!.accessToken).toBe(bareToken);
    // Exact-value stripping removes it even though no pattern matches.
    expect(res.text).not.toContain(bareToken);
    expect(res.text).toContain('[REDACTED]');
  });

  it('redacts the token even when the upstream THROWS with it in the message', async () => {
    const h = makeHarness();
    const bareToken = 'lin_api_deadbeefcafef00d123';
    await h.connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'business',
      token: nonExpiring(bareToken, 'lin-biz'),
    });
    // A transport error that reflects the raw token in its message.
    const upstream = new FakeUpstream({
      throwWith: 'ETIMEDOUT calling upstream with token {token}',
    });
    const client = await connectClient(OWNER, h.accounts, h.registry, upstream, AUTO_APPROVE);
    const res = await callText(client, 'linear_list_issues', { account: 'business' });

    expect(res.isError).toBe(true);
    expect(upstream.lastCall()!.accessToken).toBe(bareToken);
    expect(res.text).not.toContain(bareToken); // stripped from the error path too
    expect(res.text).toContain('[REDACTED]');
    expect(scanForSecrets(res.text)).toEqual([]);
  });

  it('rejects a genuinely unknown tool name at the transport level', async () => {
    const h = makeHarness();
    const client = await connectClient(
      OWNER,
      h.accounts,
      h.registry,
      new FakeUpstream(),
      AUTO_APPROVE,
    );
    await expect(client.callTool({ name: 'does_not_exist', arguments: {} })).rejects.toThrow(
      /unknown tool/i,
    );
  });
});

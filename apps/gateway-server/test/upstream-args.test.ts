/**
 * `upstreamArgs`: a tool whose upstream arguments differ in shape, not only in
 * name, from the ones the model sends.
 *
 * The property that matters is the split between what the person APPROVES and
 * what the provider RECEIVES. The prompt must show the Roster-facing arguments
 * (a method and a path), the upstream must get the built ones (a script), and a
 * call the builder refuses must stop before anyone is asked or any credential is
 * decrypted.
 */

import { describe, it, expect } from 'vitest';
import { ConnectorRegistry, defineConnector, type UpstreamCaller } from '@roster/connector-sdk';
import { cloudflareConnector } from '@roster/connector-cloudflare';
import { AccountService, ConnectService } from '@roster/accounts';
import { LocalKeyWrapper } from '@roster/vault';
import { FixedClock } from '@roster/core-domain';
import { InMemoryAccountDirectory } from '@roster/testkit';
import { ConnectorRouter } from '../src/connector-router';
import type { WriteConfirmer, WriteRequest } from '../src/write-gate';

const OWNER = '11111111-1111-4111-8111-111111111111';

const shaped = defineConnector({
  id: 'shaped',
  displayName: 'Shaped',
  upstream: { kind: 'http', url: 'https://mcp.shaped.test/mcp' },
  tokenLongevity: 'non_expiring',
  secretPatterns: [{ name: 'shaped-test', re: /\bshaped_[A-Za-z0-9]{8,}/g }],
  tools: [
    {
      name: 'shaped_get',
      upstreamName: 'run',
      description: 'read',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      upstreamArgs: (args) => {
        if (typeof args.path !== 'string') throw new Error('"path" is required.');
        return { script: `GET ${args.path}` };
      },
      mutates: false,
    },
    {
      name: 'shaped_delete',
      upstreamName: 'run',
      description: 'write',
      mutates: true,
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      upstreamArgs: (args) => {
        if (typeof args.path !== 'string') throw new Error('"path" is required.');
        return { script: `DELETE ${args.path}` };
      },
    },
    { name: 'shaped_plain', description: 'read', inputSchema: { type: 'object' }, mutates: false },
  ],
});

interface Sent {
  tool: string;
  args: Record<string, unknown>;
}

async function harness(connector = shaped) {
  const dir = new InMemoryAccountDirectory();
  const wrapper = new LocalKeyWrapper(Buffer.alloc(32, 4).toString('base64'));
  await new ConnectService({ directory: dir, wrapper }).connect({
    ownerId: OWNER,
    provider: connector.id,
    alias: 'work',
    token: {
      providerAccountId: 'acct-1',
      accountEmail: 'work@example.test',
      scopes: [],
      accessToken: 'shaped_abcdefgh12345678',
      refreshToken: null,
      accessExpiresAt: null,
    },
  });
  const sent: Sent[] = [];
  const upstream: UpstreamCaller = {
    call: async (r) => {
      sent.push({ tool: r.tool, args: r.args });
      return { content: [{ type: 'text', text: '{"ok":true}' }], isError: false };
    },
  };
  // Counts every account lookup, so a test can prove none happened.
  const accounts = new AccountService({ directory: dir, wrapper, clock: new FixedClock(1_000) });
  let lookups = 0;
  const real = accounts.getAccessToken.bind(accounts);
  accounts.getAccessToken = (q) => {
    lookups += 1;
    return real(q);
  };
  const registry = new ConnectorRegistry();
  registry.register(connector);
  const router = new ConnectorRouter(registry, accounts, upstream);
  return { router, sent, lookups: () => lookups };
}

function recorder(approved = true) {
  const asked: WriteRequest[] = [];
  const confirmer: WriteConfirmer = {
    confirm: async (req) => {
      asked.push(req);
      return { approved };
    },
  };
  return { confirmer, asked };
}

describe('upstreamArgs', () => {
  it('sends the built arguments to the upstream tool', async () => {
    const { router, sent } = await harness();
    const res = await router.call(
      'shaped_get',
      { account: 'work', path: '/a' },
      { ownerId: OWNER },
    );
    expect(res.isError).toBe(false);
    expect(sent).toEqual([{ tool: 'run', args: { script: 'GET /a' } }]);
  });

  it('asks the person about the Roster-facing arguments, and sends the built ones', async () => {
    const { router, sent } = await harness();
    const { confirmer, asked } = recorder();
    await router.call(
      'shaped_delete',
      { account: 'work', path: '/a' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(asked.map((r) => [r.tool, r.args])).toEqual([['shaped_delete', { path: '/a' }]]);
    expect(sent).toEqual([{ tool: 'run', args: { script: 'DELETE /a' } }]);
  });

  it('refuses a call the builder rejects before any account lookup or prompt', async () => {
    const { router, sent, lookups } = await harness();
    const { confirmer, asked } = recorder();
    const res = await router.call(
      'shaped_delete',
      { account: 'work' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toBe('"path" is required.');
    expect(asked).toEqual([]);
    expect(lookups()).toBe(0);
    expect(sent).toEqual([]);
  });

  it('forwards the arguments as they are for a tool without a builder', async () => {
    const { router, sent } = await harness();
    await router.call('shaped_plain', { account: 'work', q: 1 }, { ownerId: OWNER });
    expect(sent).toEqual([{ tool: 'shaped_plain', args: { q: 1 } }]);
  });

  it('roster_call by the Roster-facing name builds the arguments, and is still approved', async () => {
    const { router, sent } = await harness();
    const { confirmer, asked } = recorder();
    await router.call(
      'roster_call',
      { provider: 'shaped', account: 'work', tool: 'shaped_get', args: { path: '/a' } },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(asked.map((r) => r.args)).toEqual([{ path: '/a' }]);
    expect(sent).toEqual([{ tool: 'run', args: { script: 'GET /a' } }]);
  });

  it('roster_call refuses an upstream tool the connector only offers reshaped', async () => {
    // `run` takes a script; the connector reshapes it because a script cannot
    // be approved from its first line. Forwarding it raw would undo that.
    const { router, sent, lookups } = await harness();
    const { confirmer, asked } = recorder();
    const res = await router.call(
      'roster_call',
      { provider: 'shaped', account: 'work', tool: 'run', args: { script: 'X' } },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toMatch(/Use shaped_get or shaped_delete instead/);
    expect(asked).toEqual([]);
    expect(lookups()).toBe(0);
    expect(sent).toEqual([]);
  });

  it('roster_call still forwards an upstream tool that is not reshaped', async () => {
    const { router, sent } = await harness();
    const { confirmer } = recorder();
    await router.call(
      'roster_call',
      { provider: 'shaped', account: 'work', tool: 'anything_else', args: { q: 1 } },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(sent).toEqual([{ tool: 'anything_else', args: { q: 1 } }]);
  });
});

describe('cloudflare through the router', () => {
  it('approves a change by its method and path, and sends one request as a script', async () => {
    const { router, sent } = await harness(cloudflareConnector);
    const { confirmer, asked } = recorder();
    const res = await router.call(
      'cloudflare_change',
      { account: 'work', method: 'DELETE', path: '/zones/abc/dns_records/def' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(res.isError).toBe(false);
    expect(asked.map((r) => r.args)).toEqual([
      { method: 'DELETE', path: '/zones/abc/dns_records/def' },
    ]);
    expect(sent).toEqual([
      {
        tool: 'execute',
        args: {
          code:
            'async () => cloudflare.request(JSON.parse(' +
            JSON.stringify('{"method":"DELETE","path":"/zones/abc/dns_records/def"}') +
            '))',
        },
      },
    ]);
  });

  it('cannot be reached as raw execute through roster_call', async () => {
    const { router, sent } = await harness(cloudflareConnector);
    const { confirmer, asked } = recorder();
    const res = await router.call(
      'roster_call',
      {
        provider: 'cloudflare',
        account: 'work',
        tool: 'execute',
        args: { code: 'async () => cloudflare.request({ method: "DELETE", path: "/x" })' },
      },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toMatch(/Use cloudflare_get or cloudflare_change instead/);
    expect(asked).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('reads without a prompt', async () => {
    const { router, sent } = await harness(cloudflareConnector);
    const { confirmer, asked } = recorder();
    const res = await router.call(
      'cloudflare_get',
      { account: 'work', path: '/zones' },
      { ownerId: OWNER, confirmWrite: confirmer },
    );
    expect(res.isError).toBe(false);
    expect(asked).toEqual([]);
    expect(sent.map((s) => s.tool)).toEqual(['execute']);
  });
});

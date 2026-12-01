/**
 * A request the account tools cannot carry out is answered, not thrown.
 *
 * Found by running a real install end to end. On a fresh Roster, where only
 * Linear is switched on, "connect my Slack" came back as
 * `MCP error -32603: Unknown connector "slack"`: a protocol error, which a
 * client shows as the server being broken, with nothing about what to set up.
 * A name that is not allowed failed the same way.
 *
 * The connector tools have always answered such things with a tool result
 * marked `isError`, which an assistant can read and act on. These tests hold
 * the account tools to the same behaviour.
 */

import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ConnectorRouter } from '../src/connector-router';
import type { ConnectFlow } from '../src/connect-flow';
import { createRosterServer, type NotEnabledConnector, type RosterServerDeps } from '../src/server';
import { callText, makeHarness } from './harness';

const OWNER = '00000000-0000-4000-8000-0000000000aa';

const GMAIL_OFF: NotEnabledConnector = {
  id: 'gmail',
  displayName: 'Gmail',
  setup: 'Set ROSTER_OAUTH_GMAIL_CLIENT_ID and ROSTER_OAUTH_GMAIL_CLIENT_SECRET.',
};

/** A server with Linear switched on, Gmail known but off, and a scripted flow. */
async function serverWith(flow: Partial<ConnectFlow> | null, extra: RosterServerDeps = {}) {
  const { accounts, registry } = makeHarness();
  const router = new ConnectorRouter(registry, accounts, {
    call: async () => ({ content: {}, isError: false }),
  });
  const server = createRosterServer(
    { ownerId: OWNER },
    {
      router,
      accounts,
      ...(flow ? { connectFlow: flow as ConnectFlow } : {}),
      notEnabled: [GMAIL_OFF],
      ...extra,
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

/** A flow that must not be reached. */
const untouched: Partial<ConnectFlow> = {
  startForBrowser: () => Promise.reject(new Error('the flow should not have been started')),
};

describe('roster_connect_account, for a connector that cannot be used here', () => {
  it('says how to set up one that exists but is switched off', async () => {
    const client = await serverWith(untouched);
    const res = await callText(client, 'roster_connect_account', {
      provider: 'gmail',
      alias: 'team',
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Gmail is not set up on this Roster');
    expect(res.text).toContain('ROSTER_OAUTH_GMAIL_CLIENT_ID');
    expect(res.text).toContain('ROSTER_OAUTH_GMAIL_CLIENT_SECRET');
    // And what can be connected instead, so the answer is not a dead end.
    expect(res.text).toContain('Available on this Roster now: linear.');
  });

  it('says plainly when there is no such connector at all', async () => {
    const client = await serverWith(untouched);
    const res = await callText(client, 'roster_connect_account', {
      provider: 'notion',
      alias: 'notes',
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Roster has no connector called "notion"');
    expect(res.text).toContain('Available on this Roster now: linear.');
    expect(res.text).not.toContain('is not set up');
  });

  it('still starts the flow for a connector that is on', async () => {
    const client = await serverWith({
      startForBrowser: async ({ provider, alias }) => ({
        connectUrl: 'http://127.0.0.1:8080/connect?t=ticket',
        provider,
        alias,
        expiresInSec: 300,
      }),
    });
    const res = await callText(client, 'roster_connect_account', {
      provider: 'linear',
      alias: 'work',
    });
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.text).connectUrl).toBe('http://127.0.0.1:8080/connect?t=ticket');
  });
});

describe('an account tool that fails', () => {
  it('answers with the reason instead of a protocol error', async () => {
    // What the real flow raises for a name it does not allow.
    const client = await serverWith({
      startForBrowser: () =>
        Promise.reject(
          new Error('Invalid alias "Not A Name!". Use letters, digits, hyphen or underscore.'),
        ),
    });
    // `callText` awaits the call: a protocol error would reject here.
    const res = await callText(client, 'roster_connect_account', {
      provider: 'linear',
      alias: 'Not A Name!',
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Invalid alias');
  });

  it('removes anything secret-shaped from the reason', async () => {
    const token = `rst_${'a1B2c3D4'.repeat(5)}`;
    const client = await serverWith({
      startForBrowser: () => Promise.reject(new Error(`the provider echoed ${token} back`)),
    });
    const res = await callText(client, 'roster_connect_account', {
      provider: 'linear',
      alias: 'work',
    });
    expect(res.isError).toBe(true);
    expect(res.text).not.toContain(token);
    expect(res.text).toContain('the provider echoed');
  });

  it('is marked as an error when connecting is not available at all', async () => {
    // This used to come back as a successful result with an `error` field in
    // it, which a client has no reason to treat as a failure.
    const client = await serverWith(null);
    const res = await callText(client, 'roster_connect_account', {
      provider: 'linear',
      alias: 'work',
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('not configured on this server');
  });

  it('leaves a call to a tool that does not exist as a protocol error', async () => {
    // Not a failed tool: there is no tool. That one is the client's mistake.
    const client = await serverWith(untouched);
    await expect(client.callTool({ name: 'no_such_tool', arguments: {} })).rejects.toThrow(
      /Unknown tool/,
    );
  });
});

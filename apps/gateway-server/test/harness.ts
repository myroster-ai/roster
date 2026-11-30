/**
 * Test harness: wires the real gateway server (management tools + connector
 * router) against in-memory fakes and an MCP client over an in-memory transport
 * — a full end-to-end path with no network and no live provider.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ConnectorRegistry, type UpstreamCaller } from '@roster/connector-sdk';
import { linearConnector } from '@roster/connector-linear';
import { AccountService, ConnectService } from '@roster/accounts';
import { LocalKeyWrapper } from '@roster/vault';
import { FixedClock } from '@roster/core-domain';
import { InMemoryAccountDirectory } from '@roster/testkit';
import { ConnectorRouter } from '../src/connector-router';
import { createRosterServer } from '../src/server';
import type { WriteConfirmer } from '../src/write-gate';

export const MASTER = Buffer.alloc(32, 5).toString('base64');

export function makeHarness() {
  const dir = new InMemoryAccountDirectory();
  const wrapper = new LocalKeyWrapper(MASTER);
  const clock = new FixedClock(1_000_000);
  const connect = new ConnectService({ directory: dir, wrapper });
  const accounts = new AccountService({ directory: dir, wrapper, clock });
  const registry = new ConnectorRegistry();
  registry.register(linearConnector);
  return { dir, wrapper, clock, connect, accounts, registry };
}

/**
 * Auto-approves writes. Used by tests that exercise FORWARDING, not the gate —
 * the gate has its own suite (write-gate.test.ts). Passing it explicitly keeps
 * the default path refusing, so a test never approves a write by omission.
 */
export const AUTO_APPROVE: WriteConfirmer = { confirm: async () => ({ approved: true }) };

export async function connectClient(
  ownerId: string,
  accounts: AccountService,
  registry: ConnectorRegistry,
  upstream: UpstreamCaller,
  confirmWrite?: WriteConfirmer,
): Promise<Client> {
  const router = new ConnectorRouter(registry, accounts, upstream);
  const server = createRosterServer({ ownerId, confirmWrite }, { router, accounts });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

export interface CallText {
  text: string;
  isError: boolean;
}

export async function callText(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<CallText> {
  const res = await client.callTool({ name, arguments: args });
  const content = (res.content ?? []) as Array<{ type: string; text: string }>;
  return { text: content[0]?.text ?? '', isError: res.isError === true };
}

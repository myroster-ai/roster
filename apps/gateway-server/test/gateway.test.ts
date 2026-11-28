import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createRosterServer } from '../src/server';

async function connect() {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createRosterServer({ ownerId: 'user_test' });
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

describe('Roster gateway (in-memory e2e)', () => {
  it('completes the handshake and lists management tools', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('roster_list_accounts');
    expect(names).toContain('roster_list_providers');
  });

  it('returns an empty account list for a fresh owner', async () => {
    const { client } = await connect();
    const res = await client.callTool({ name: 'roster_list_accounts', arguments: {} });
    const content = res.content as Array<{ type: string; text: string }>;
    expect(content[0]!.type).toBe('text');
    expect(JSON.parse(content[0]!.text)).toEqual([]);
  });
});

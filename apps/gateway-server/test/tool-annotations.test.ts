/**
 * MCP tool annotations (readOnlyHint, destructiveHint, idempotentHint,
 * openWorldHint).
 *
 * Clients and directories read them to show which tools are safe. They are
 * hints: Roster's approval prompt and read-only accounts never depend on them.
 * What these tests hold is that the hints tell the truth about what Roster
 * actually gates, so a client is never told a gated write is read-only.
 */

import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { BUNDLED_CONNECTORS } from '../src/bundled-connectors';
import { connectorToolAnnotations } from '../src/connector-router';
import { introspectionTools, createIntrospectionServer } from '../src/stdio';

/** Every tool that can delete or overwrite something. Decided per tool. */
const DESTRUCTIVE = [
  'clickup_update_task',
  'cloudflare_change',
  'craft_write',
  'linear_delete_attachment',
  'linear_delete_comment',
  'linear_delete_status_update',
  'linear_update_comment',
  'linear_update_document',
  'linear_update_initiative',
  'linear_update_issue',
  'linear_update_issue_label',
  'linear_update_milestone',
  'linear_update_project',
  'linear_update_status_update',
  'notion_update_page',
  'roster_call',
  'roster_disconnect_account',
];

const MANAGEMENT_READS = ['roster_list_accounts', 'roster_list_providers'];

describe('tool annotations', () => {
  const tools = introspectionTools();

  it('are on every tool, with the two hints that always apply', () => {
    for (const tool of tools) {
      expect(typeof tool.annotations.readOnlyHint, tool.name).toBe('boolean');
      expect(typeof tool.annotations.openWorldHint, tool.name).toBe('boolean');
    }
  });

  it('call a connector tool read-only exactly when Roster does not gate it', () => {
    for (const def of BUNDLED_CONNECTORS) {
      for (const spec of def.tools) {
        const listed = tools.find((t) => t.name === spec.name);
        expect(listed?.annotations.readOnlyHint, spec.name).toBe(spec.mutates !== true);
        // Every connector tool talks to an outside app.
        expect(listed?.annotations.openWorldHint, spec.name).toBe(true);
      }
    }
  });

  it('make every connector write state whether it can destroy', () => {
    // Forces the decision on whoever adds a write: omitted would silently
    // read as "only adds", the hint a client trusts most.
    for (const def of BUNDLED_CONNECTORS) {
      for (const spec of def.tools.filter((t) => t.mutates)) {
        expect(typeof spec.destructive, spec.name).toBe('boolean');
      }
    }
  });

  it('mark exactly the expected tools destructive', () => {
    const destructive = tools
      .filter((t) => t.annotations.destructiveHint === true)
      .map((t) => t.name)
      .sort();
    expect(destructive).toEqual([...DESTRUCTIVE].sort());
  });

  it('call only the listing management tools read-only', () => {
    const readOnly = tools
      .filter((t) => t.name.startsWith('roster_') && t.annotations.readOnlyHint)
      .map((t) => t.name)
      .sort();
    expect(readOnly).toEqual([...MANAGEMENT_READS].sort());
  });

  it('describe a write that does not say as destructive, the safe guess', () => {
    const spec = { name: 'x_write', description: '', inputSchema: {}, mutates: true };
    expect(connectorToolAnnotations(spec).destructiveHint).toBe(true);
    expect(connectorToolAnnotations({ ...spec, destructive: false }).destructiveHint).toBe(false);
  });

  it('leave destructiveHint off read-only tools, where it means nothing', () => {
    for (const tool of tools) {
      if (tool.annotations.readOnlyHint) {
        expect(tool.annotations.destructiveHint, tool.name).toBeUndefined();
      }
    }
  });

  it('reach a client over MCP', async () => {
    const server = createIntrospectionServer();
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(st), client.connect(ct)]);

    const { tools: listed } = await client.listTools();
    const byName = new Map(listed.map((t) => [t.name, t.annotations]));
    expect(byName.get('linear_list_issues')).toEqual({ readOnlyHint: true, openWorldHint: true });
    expect(byName.get('roster_disconnect_account')).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(byName.get('gmail_create_draft')).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
    await client.close();
  });
});

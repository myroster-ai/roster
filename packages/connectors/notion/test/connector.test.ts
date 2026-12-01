import { describe, it, expect } from 'vitest';
import { ConnectorRegistry, isIdTokenIdentity, upstreamToolName } from '@roster/connector-sdk';
import { notionConnector } from '../src/index';

describe('notion connector definition', () => {
  it('is an HTTP connector on Notion’s official server', () => {
    expect(notionConnector.id).toBe('notion');
    expect(notionConnector.upstream).toEqual({ kind: 'http', url: 'https://mcp.notion.com/mcp' });
    expect(notionConnector.clientRegistration ?? 'dynamic').toBe('dynamic');
  });

  it('registers cleanly in a registry', () => {
    const r = new ConnectorRegistry();
    r.register(notionConnector);
    expect(r.get('notion').displayName).toBe('Notion');
  });

  it('offers a curated set, all notion_-prefixed, mapped to Notion’s names', () => {
    const names = notionConnector.tools.map((t) => t.name);
    expect(names.length).toBeLessThan(15); // Notion lists 77; never the whole surface
    for (const n of names) expect(n).toMatch(/^notion_[a-z_]+$/);
    expect(new Set(names).size).toBe(names.length);
    for (const t of notionConnector.tools) expect(upstreamToolName(t)).toMatch(/^notion-[a-z-]+$/);
  });

  it('flags the writes as mutating', () => {
    const writes = notionConnector.tools.filter((t) => t.mutates).map((t) => t.name);
    expect(writes.sort()).toEqual([
      'notion_create_comment',
      'notion_create_pages',
      'notion_update_page',
    ]);
  });

  it('lets reads pass extra fields and makes writes declare every field', () => {
    // The gateway refuses undeclared arguments on a write, so a write schema
    // that claimed to allow more would only produce refusals.
    for (const t of notionConnector.tools) {
      const s = t.inputSchema as { additionalProperties?: boolean; properties: object };
      expect(s.additionalProperties, t.name).toBe(!t.mutates);
      expect(s.properties).not.toHaveProperty('account');
    }
  });

  describe('identity', () => {
    const spec = notionConnector.identity;
    if (!spec || isIdTokenIdentity(spec)) throw new Error('expected a tool identity');

    // Shape of a real `notion-get-self` answer, with invented values.
    const self = (workspaceId: string) => ({
      workspace: { id: workspaceId, name: 'Studio' },
      user: {
        type: 'person',
        id: '11111111-2222-4333-8444-555555555555',
        name: 'Sam',
        email: 'sam@example.com',
      },
    });

    it('calls get-self', () => {
      expect(spec.tool).toBe('notion-get-self');
    });

    it('keys the account on workspace and user together', () => {
      expect(spec.extract(self('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'))).toEqual({
        providerAccountId:
          'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/11111111-2222-4333-8444-555555555555',
        accountEmail: 'sam@example.com',
        label: 'Studio',
      });
    });

    it('tells one person’s two workspaces apart', () => {
      // The user id is the same in both; the account must not be.
      const a = spec.extract(self('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'));
      const b = spec.extract(self('ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee'));
      expect(a.providerAccountId).not.toBe(b.providerAccountId);
    });

    it('refuses an answer without a workspace or user id', () => {
      expect(() => spec.extract({ user: { id: 'u' } })).toThrow(/no workspace id/);
      expect(() => spec.extract({ workspace: { id: 'w' } })).toThrow(/no user id/);
    });
  });
});

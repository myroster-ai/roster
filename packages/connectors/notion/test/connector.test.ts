import { describe, it, expect } from 'vitest';
import { ConnectorRegistry, isIdTokenIdentity, upstreamToolName } from '@roster/connector-sdk';
import { notionConnector } from '../src/index';
import fixture from './fixtures/upstream-tools.json';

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

  const upstream = (
    fixture as {
      tools: Record<string, { properties: string[]; required: string[]; readOnly: boolean }>;
    }
  ).tools;

  it('offers Notion’s tools, notion_-prefixed, less its own AI features', () => {
    const names = notionConnector.tools.map((t) => t.name);
    for (const n of names) expect(n).toMatch(/^notion_[a-z_]+$/);
    expect(new Set(names).size).toBe(names.length);
    const mapped = notionConnector.tools.map((t) => upstreamToolName(t));
    for (const up of mapped) expect(upstream, up).toHaveProperty([up]);
    // Left out: Notion's agents and their sessions, its AI skills and memory,
    // the sidebar, and its setup guides. roster_call reaches them, after asking.
    const left = Object.keys(upstream).filter((n) => !mapped.includes(n));
    expect(left.sort()).toEqual([
      'notion-complete-mcp-setup',
      'notion-convert-page-to-skill',
      'notion-download-skill',
      'notion-get-enabled-skills',
      'notion-get-session-status',
      'notion-get-setup-guide',
      'notion-get-sidebar-tabs',
      'notion-get-tool-access',
      'notion-list-session-events',
      'notion-memory-search',
      'notion-query-sessions',
      'notion-read-session-event',
      'notion-search-agents',
      'notion-search-sessions',
      'notion-send-message-to-session',
      'notion-spawn-session',
      'notion-stop-session',
      'notion-update-sidebar-tabs',
      'notion-update-skill-settings',
      'notion-upload-skill',
      'notion-wait-session',
    ]);
  });

  it('treats as a read only what Notion itself labels read-only', () => {
    // A read runs without approval, on read-only accounts too. So a tool is a
    // read here only if Notion's own readOnlyHint says so; anything else must
    // ask. Re-fetch the fixture when Notion changes its tools.
    const reads = notionConnector.tools.filter((t) => !t.mutates);
    expect(reads.length).toBeGreaterThan(0);
    for (const t of reads) expect(upstream[upstreamToolName(t)]?.readOnly, t.name).toBe(true);
  });

  it('declares on each write only arguments Notion takes, and every one it requires', () => {
    for (const t of notionConnector.tools.filter((x) => x.mutates)) {
      const s = t.inputSchema as { properties: object; required?: string[] };
      const theirs = upstream[upstreamToolName(t)]!;
      for (const p of Object.keys(s.properties)) {
        expect(theirs.properties, `${t.name}.${p}`).toContain(p);
      }
      for (const r of theirs.required)
        expect(s.required ?? [], `${t.name} requires ${r}`).toContain(r);
    }
  });

  it('marks every write that can delete or overwrite as destructive', () => {
    for (const t of notionConnector.tools.filter((x) => x.mutates)) {
      expect(typeof t.destructive, t.name).toBe('boolean');
      if (/_(update|delete|move|restore_version|resolve|set_discussion)/.test(t.name)) {
        expect(t.destructive, t.name).toBe(true);
      }
    }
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

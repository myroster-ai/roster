import { describe, it, expect } from 'vitest';
import { ConnectorRegistry, isIdTokenIdentity, upstreamToolName } from '@roster/connector-sdk';
import { clickupConnector } from '../src/index';
import fixture from './fixtures/upstream-tools.json';

describe('clickup connector definition', () => {
  it('is an HTTP connector on ClickUp’s official server', () => {
    expect(clickupConnector.id).toBe('clickup');
    expect(clickupConnector.upstream).toEqual({
      kind: 'http',
      url: 'https://mcp.clickup.com/mcp',
    });
    expect(clickupConnector.clientRegistration ?? 'dynamic').toBe('dynamic');
  });

  it('registers cleanly in a registry', () => {
    const r = new ConnectorRegistry();
    r.register(clickupConnector);
    expect(r.get('clickup').displayName).toBe('ClickUp');
  });

  const upstream = (
    fixture as {
      tools: Record<string, { properties: string[]; required: string[]; readOnly: boolean }>;
    }
  ).tools;

  it('offers ClickUp’s tools under ClickUp’s own names, less the ones left out on purpose', () => {
    const names = clickupConnector.tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of clickupConnector.tools) {
      expect(t.name).toMatch(/^clickup_[a-z_]+$/);
      expect(upstreamToolName(t)).toBe(t.name);
      expect(upstream, t.name).toHaveProperty([t.name]);
    }
    // Left out: the bulk operator and its catalog (one call can change anything,
    // which no prompt can show), ClickUp Brain's AI skills, and a deprecated
    // alias of clickup_create_comment. roster_call reaches them, after asking.
    const left = Object.keys(upstream).filter((n) => !names.includes(n));
    expect(left.sort()).toEqual([
      'clickup_create_skill',
      'clickup_create_task_comment',
      'clickup_delete_skill',
      'clickup_execute_operator',
      'clickup_get_operators',
      'clickup_get_schema',
      'clickup_get_skill',
      'clickup_search_skills',
      'clickup_update_skill',
    ]);
  });

  it('treats as a read only what ClickUp itself labels read-only', () => {
    // A read runs without approval, on read-only accounts too. So a tool is a
    // read here only if ClickUp's own readOnlyHint says so; anything else must
    // ask. Re-fetch the fixture when ClickUp changes its tools.
    const reads = clickupConnector.tools.filter((t) => !t.mutates);
    expect(reads.length).toBeGreaterThan(0);
    for (const t of reads) expect(upstream[upstreamToolName(t)]?.readOnly, t.name).toBe(true);
  });

  it('declares on each write only arguments ClickUp takes, and every one it requires', () => {
    for (const t of clickupConnector.tools.filter((x) => x.mutates)) {
      const s = t.inputSchema as { properties: object; required?: string[] };
      const theirs = upstream[t.name]!;
      for (const p of Object.keys(s.properties))
        expect(theirs.properties, `${t.name}.${p}`).toContain(p);
      for (const r of theirs.required)
        expect(s.required ?? [], `${t.name} requires ${r}`).toContain(r);
    }
  });

  it('never forwards a credential for ClickUp to send elsewhere', () => {
    // attach_task_file's auth_header is sent with the download of file_url.
    const attach = clickupConnector.tools.find((t) => t.name === 'clickup_attach_task_file')!;
    expect((attach.inputSchema as { properties: object }).properties).not.toHaveProperty(
      'auth_header',
    );
  });

  it('marks every write that can delete or overwrite as destructive', () => {
    for (const t of clickupConnector.tools.filter((x) => x.mutates)) {
      expect(typeof t.destructive, t.name).toBe('boolean');
      if (/_(update|delete|remove|merge|move)_/.test(t.name))
        expect(t.destructive, t.name).toBe(true);
      if (/_(create|add|send|start|stop|react|request|attach)_/.test(t.name)) {
        expect(t.destructive, t.name).toBe(false);
      }
    }
  });

  it('lets reads pass extra fields and makes writes declare every field', () => {
    // The gateway refuses undeclared arguments on a write, so a write schema
    // that claimed to allow more would only produce refusals.
    for (const t of clickupConnector.tools) {
      const s = t.inputSchema as { additionalProperties?: boolean; properties: object };
      expect(s.additionalProperties, t.name).toBe(!t.mutates);
      expect(s.properties).not.toHaveProperty('account');
    }
  });

  describe('identity', () => {
    const spec = clickupConnector.identity;
    if (!spec || isIdTokenIdentity(spec)) throw new Error('expected a tool identity');

    // Shape of a real `clickup_get_user` answer, with invented values.
    const user = {
      id: 81234567,
      username: 'Sam Example',
      email: 'sam@example.com',
      initials: 'SE',
      timezone: 'Europe/Paris',
      week_start_day: 'monday',
      current_time: '2026-12-03T14:02:54+01:00',
    };

    it('calls get_user', () => {
      expect(spec.tool).toBe('clickup_get_user');
    });

    it('keys the account on the ClickUp user id', () => {
      expect(spec.extract(user)).toEqual({
        providerAccountId: '81234567',
        accountEmail: 'sam@example.com',
        label: 'Sam Example',
      });
    });

    it('accepts the id as digits in a string too', () => {
      expect(spec.extract({ ...user, id: '81234567' }).providerAccountId).toBe('81234567');
    });

    it('refuses an answer without a usable user id', () => {
      for (const bad of [
        {},
        { id: null },
        { id: '' },
        { id: 'abc' },
        { id: 1.5 },
        { id: 0 },
        { id: -5 },
        { id: '007' },
        null,
      ]) {
        expect(() => spec.extract(bad), JSON.stringify(bad)).toThrow(/no user id/);
      }
    });
  });
});

import { describe, it, expect } from 'vitest';
import { ConnectorRegistry, isIdTokenIdentity, upstreamToolName } from '@roster/connector-sdk';
import { clickupConnector } from '../src/index';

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

  it('offers a curated set under ClickUp’s own names', () => {
    const names = clickupConnector.tools.map((t) => t.name);
    expect(names.length).toBeLessThan(15); // ClickUp lists 75; never the whole surface
    expect(new Set(names).size).toBe(names.length);
    for (const t of clickupConnector.tools) {
      expect(t.name).toMatch(/^clickup_[a-z_]+$/);
      expect(upstreamToolName(t)).toBe(t.name);
    }
  });

  it('flags the writes as mutating, and only a task update as destructive', () => {
    const writes = clickupConnector.tools.filter((t) => t.mutates);
    expect(writes.map((t) => t.name).sort()).toEqual([
      'clickup_create_comment',
      'clickup_create_task',
      'clickup_update_task',
    ]);
    expect(writes.filter((t) => t.destructive).map((t) => t.name)).toEqual(['clickup_update_task']);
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

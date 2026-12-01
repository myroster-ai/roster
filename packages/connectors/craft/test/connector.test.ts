import { describe, it, expect } from 'vitest';
import { ConnectorRegistry, isIdTokenIdentity, upstreamToolName } from '@roster/connector-sdk';
import { craftConnector } from '../src/index';

describe('craft connector definition', () => {
  it('is an HTTP connector on Craft’s official server', () => {
    expect(craftConnector.id).toBe('craft');
    expect(craftConnector.upstream).toEqual({ kind: 'http', url: 'https://mcp.craft.do/my/mcp' });
    expect(craftConnector.clientRegistration ?? 'dynamic').toBe('dynamic');
  });

  it('registers cleanly in a registry', () => {
    const r = new ConnectorRegistry();
    r.register(craftConnector);
    expect(r.get('craft').displayName).toBe('Craft');
  });

  it('offers read and write, and leaves Craft’s widget tools out', () => {
    const map = Object.fromEntries(craftConnector.tools.map((t) => [t.name, upstreamToolName(t)]));
    expect(map).toEqual({ craft_read: 'craft_read', craft_write: 'craft_write' });
  });

  it('flags only the write tool as mutating', () => {
    const byName = Object.fromEntries(
      craftConnector.tools.map((t) => [t.name, t.mutates ?? false]),
    );
    expect(byName).toEqual({ craft_read: false, craft_write: true });
  });

  it('takes exactly one command string, and no account param', () => {
    for (const t of craftConnector.tools) {
      const s = t.inputSchema as { properties: Record<string, unknown>; required: string[] };
      expect(Object.keys(s.properties)).toEqual(['command']);
      expect(s.required).toEqual(['command']);
    }
  });

  describe('identity', () => {
    const spec = craftConnector.identity;
    if (!spec || isIdTokenIdentity(spec)) throw new Error('expected a tool identity');

    it('asks for the connection info', () => {
      expect(spec.tool).toBe('craft_read');
      expect(spec.args).toEqual({ command: 'connection info' });
    });

    it('keys the account on the space', () => {
      // Shape of a real `connection info` answer, with invented values.
      const result = {
        space: { id: '0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d', name: 'Studio', timezone: 'UTC' },
        utc: { time: '2026-12-01T00:00:00.000Z' },
      };
      expect(spec.extract(result)).toEqual({
        providerAccountId: '0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d',
        accountEmail: null,
        label: 'Studio',
      });
    });

    it('refuses an answer without a space id', () => {
      expect(() => spec.extract({ space: { name: 'Studio' } })).toThrow(/no space id/);
      expect(() => spec.extract('not json')).toThrow(/no space id/);
    });
  });
});

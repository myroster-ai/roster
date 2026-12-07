import { describe, it, expect } from 'vitest';
import {
  ConnectorRegistry,
  isIdTokenIdentity,
  upstreamArguments,
  upstreamToolName,
} from '@roster/connector-sdk';
import { craftConnector } from '../src/index';
import fixture from './fixtures/upstream-tools.json';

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
    const byName = Object.fromEntries(craftConnector.tools.map((t) => [t.name, t.mutates]));
    expect(byName).toEqual({ craft_read: false, craft_write: true });
  });

  it('maps only to tools on Craft’s server, and reads only what Craft labels read-only', () => {
    const upstream = (fixture as { tools: Record<string, { readOnly: boolean }> }).tools;
    for (const t of craftConnector.tools) {
      expect(upstream, t.name).toHaveProperty([upstreamToolName(t)]);
      if (!t.mutates) expect(upstream[upstreamToolName(t)]?.readOnly, t.name).toBe(true);
    }
  });

  it('takes exactly one command string, and no account param', () => {
    for (const t of craftConnector.tools) {
      const s = t.inputSchema as { properties: Record<string, unknown>; required: string[] };
      expect(Object.keys(s.properties)).toEqual(['command']);
      expect(s.required).toEqual(['command']);
    }
  });

  describe('craft_write refuses a chain too long to show in full', () => {
    const write = craftConnector.tools.find((t) => t.name === 'craft_write');
    const check = (command: string) => upstreamArguments(write!, { command });

    it('passes a short command, and a short chain the prompt shows whole', () => {
      expect(check('tasks add --markdown "Call Sam"')).toEqual({
        command: 'tasks add --markdown "Call Sam"',
      });
      expect(() => check('tasks add --markdown "a"; tasks add --markdown "b"')).not.toThrow();
    });

    it('passes a long single command', () => {
      expect(() => check(`blocks update abc --markdown "${'x'.repeat(400)}"`)).not.toThrow();
    });

    it('refuses a long chain, wherever the ";" is', () => {
      const pad = 'Follow up with Sam on the Q3 roadmap review';
      for (const command of [
        `tasks add --markdown "${pad}"; documents delete 1a2b3c; tasks add --markdown "${pad}"`,
        `tasks add --markdown "${pad}; ${pad}; ${pad}"`,
      ]) {
        expect(() => check(command), command).toThrow(/one command per craft_write call/);
      }
    });

    it('measures the command as the prompt shows it, whitespace collapsed', () => {
      // Padding a short chain does not get it refused, because the prompt shows
      // it whole...
      expect(() =>
        check(`documents delete 1a2b3c;${' '.repeat(200)}tasks add --markdown "x"`),
      ).not.toThrow();
      // ...and newlines do not get a long one through.
      const pad = 'x'.repeat(60);
      expect(() => check(`tasks add --markdown "${pad}";\n\ndocuments delete ${pad}`)).toThrow(
        /one command per craft_write call/,
      );
    });

    it('applies to roster_call naming craft_write as well', () => {
      // The router applies upstreamArgs to roster_call by the Roster-facing
      // name, and craft_write's Roster and upstream names are the same.
      expect(upstreamToolName(write!)).toBe('craft_write');
      expect(write!.upstreamArgs).toBeDefined();
    });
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

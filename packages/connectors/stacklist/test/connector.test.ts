import { describe, it, expect } from 'vitest';
import { ConnectorRegistry, isIdTokenIdentity, upstreamToolName } from '@roster/connector-sdk';
import { stacklistConnector } from '../src/index';
import { mismatchedWriteArguments } from '@roster/testkit';
import fixture from './fixtures/upstream-tools.json';

/** Stacklist's retired tools: they change nothing and only point to the page tools. */
const LEFT_OUT = ['list_collections', 'update_collection'];

const upstream = fixture.tools as Record<
  string,
  { properties: string[]; required: string[]; readOnly: boolean }
>;

describe('stacklist connector definition', () => {
  it('is an HTTP connector on Stacklist’s official server', () => {
    expect(stacklistConnector.id).toBe('stacklist');
    expect(stacklistConnector.upstream).toEqual({
      kind: 'http',
      url: 'https://mcp.stacklist.com/mcp',
    });
    expect(stacklistConnector.clientRegistration ?? 'dynamic').toBe('dynamic');
  });

  it('registers cleanly in a registry', () => {
    const r = new ConnectorRegistry();
    r.register(stacklistConnector);
    expect(r.get('stacklist').displayName).toBe('Stacklist');
  });

  it('offers every Stacklist tool but the retired ones, as stacklist_<name>', () => {
    const offered = stacklistConnector.tools.map(upstreamToolName).sort();
    const expected = Object.keys(upstream)
      .filter((n) => !LEFT_OUT.includes(n))
      .sort();
    expect(offered).toEqual(expected);
    for (const t of stacklistConnector.tools) {
      expect(t.name).toBe(`stacklist_${upstreamToolName(t)}`);
    }
  });

  it('treats as a read exactly the tools Stacklist labels read-only', () => {
    // The central test holds every read to its label; this also holds every
    // labelled read to being offered as one, so no read asks for approval.
    for (const t of stacklistConnector.tools) {
      expect(t.mutates, t.name).toBe(!upstream[upstreamToolName(t)]!.readOnly);
    }
  });

  it('says of every write whether it can delete or overwrite', () => {
    for (const t of stacklistConnector.tools.filter((x) => x.mutates)) {
      expect(typeof t.destructive, t.name).toBe('boolean');
    }
  });

  it('declares on its writes only arguments Stacklist takes, and every one it requires', () => {
    expect(mismatchedWriteArguments(stacklistConnector, fixture)).toEqual([]);
  });

  it('keeps Stacklist’s own argument names on every tool, reads included', () => {
    for (const t of stacklistConnector.tools) {
      const s = t.inputSchema as { properties: Record<string, unknown>; required?: string[] };
      const u = upstream[upstreamToolName(t)]!;
      expect(Object.keys(s.properties).sort(), t.name).toEqual(u.properties);
      expect([...(s.required ?? [])].sort(), t.name).toEqual(u.required);
    }
  });

  it('takes no account argument of its own', () => {
    for (const t of stacklistConnector.tools) {
      const s = t.inputSchema as { properties: Record<string, unknown> };
      expect(s.properties, t.name).not.toHaveProperty('account');
    }
  });

  describe('identity', () => {
    const spec = stacklistConnector.identity;
    if (!spec || isIdTokenIdentity(spec)) throw new Error('expected a tool identity');

    it('asks for the profile', () => {
      expect(spec.tool).toBe('get_profile');
      expect(spec.args).toEqual({});
    });

    it('keys the account on the user id, labelled with the username', () => {
      // Shape of a real get_profile answer, with invented values.
      const result = {
        success: true,
        data: {
          userId: '0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d',
          username: 'studio',
          email: 'someone@example.com',
          fullName: 'Someone',
          plan: 'free',
        },
        metadata: { code: 'OK' },
      };
      expect(spec.extract(result)).toEqual({
        providerAccountId: '0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d',
        accountEmail: 'someone@example.com',
        label: 'studio',
      });
    });

    it('does without an email or a username', () => {
      expect(spec.extract({ data: { userId: 'u1', email: '', username: null } })).toEqual({
        providerAccountId: 'u1',
        accountEmail: null,
        label: undefined,
      });
    });

    it('refuses an answer without a user id', () => {
      expect(() => spec.extract({ success: false, data: null })).toThrow(/no user id/);
      expect(() => spec.extract({ data: { userId: '' } })).toThrow(/no user id/);
      expect(() => spec.extract('not json')).toThrow(/no user id/);
    });
  });
});

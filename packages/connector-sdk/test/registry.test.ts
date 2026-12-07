import { describe, it, expect } from 'vitest';
import { defineConnector, ConnectorRegistry, type ConnectorDefinition } from '../src/index';

const linear: ConnectorDefinition = defineConnector({
  id: 'linear',
  displayName: 'Linear',
  authProviderId: 'linear',
  upstream: { kind: 'http', url: 'https://mcp.linear.app/mcp' },
  tokenLongevity: 'refresh',
  secretPatterns: [{ name: 'linear-test', re: /\btest_[A-Za-z0-9]{8,}/g }],
  tools: [
    {
      name: 'linear_list_issues',
      description: 'List issues in a team.',
      inputSchema: { type: 'object', properties: { team: { type: 'string' } } },
      mutates: false,
    },
  ],
});

describe('defineConnector', () => {
  it('rejects a bad id', () => {
    expect(() => defineConnector({ ...linear, id: 'Linear!' })).toThrow(/invalid connector id/i);
  });
  it('rejects a connector with no tools', () => {
    expect(() => defineConnector({ ...linear, tools: [] })).toThrow(/no tools/i);
  });
  it('rejects duplicate tool names', () => {
    expect(() =>
      defineConnector({ ...linear, tools: [linear.tools[0]!, linear.tools[0]!] }),
    ).toThrow(/duplicate tool/i);
  });
});

describe('ConnectorRegistry', () => {
  it('registers, gets and lists', () => {
    const r = new ConnectorRegistry();
    r.register(linear);
    expect(r.get('linear').displayName).toBe('Linear');
    expect(r.ids()).toEqual(['linear']);
  });
  it('rejects duplicate registration', () => {
    const r = new ConnectorRegistry();
    r.register(linear);
    expect(() => r.register(linear)).toThrow(/already registered/i);
  });
  it('throws on unknown connector', () => {
    expect(() => new ConnectorRegistry().get('nope')).toThrow(/unknown connector/i);
  });
});

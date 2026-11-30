import { describe, it, expect } from 'vitest';
import { ConnectorRegistry, upstreamArguments, upstreamToolName } from '@roster/connector-sdk';
import { cloudflareConnector } from '../src/index';

const tool = (name: string) => {
  const spec = cloudflareConnector.tools.find((t) => t.name === name);
  if (!spec) throw new Error(`no tool ${name}`);
  return spec;
};

describe('cloudflare connector definition', () => {
  it('is a valid HTTP-injectable connector', () => {
    expect(cloudflareConnector.id).toBe('cloudflare');
    expect(cloudflareConnector.upstream).toEqual({
      kind: 'http',
      url: 'https://mcp.cloudflare.com/mcp',
    });
    expect(cloudflareConnector.authProviderId).toBe('cloudflare');
  });

  it('registers cleanly in a registry', () => {
    const r = new ConnectorRegistry();
    r.register(cloudflareConnector);
    expect(r.get('cloudflare').displayName).toBe('Cloudflare');
  });

  it('exposes a curated tool set, all cloudflare_-prefixed', () => {
    const names = cloudflareConnector.tools.map((t) => t.name);
    expect(names).toEqual([
      'cloudflare_get',
      'cloudflare_change',
      'cloudflare_search_api',
      'cloudflare_search_docs',
    ]);
  });

  it('maps each Roster tool to an upstream tool name', () => {
    const map = Object.fromEntries(
      cloudflareConnector.tools.map((t) => [t.name, upstreamToolName(t)]),
    );
    expect(map).toEqual({
      cloudflare_get: 'execute',
      cloudflare_change: 'execute',
      cloudflare_search_api: 'search',
      cloudflare_search_docs: 'docs',
    });
  });

  it('approves the change tool and nothing that only reads', () => {
    const mutating = cloudflareConnector.tools.filter((t) => t.mutates).map((t) => t.name);
    expect(mutating).toEqual(['cloudflare_change']);
  });

  it('never forwards a read or change tool to execute as it is', () => {
    // Both reach `execute`, which runs any script. What reaches it must be
    // the script built from the arguments, never the arguments themselves.
    for (const name of ['cloudflare_get', 'cloudflare_change']) {
      expect(tool(name).upstreamArgs, name).toBeTypeOf('function');
    }
    const sent = upstreamArguments(tool('cloudflare_get'), { path: '/zones' });
    expect(Object.keys(sent)).toEqual(['code']);
    expect(sent.code).toMatch(/^async \(\) => cloudflare\.request\(JSON\.parse\(/);
  });

  it('shares one path rule between the schemas and the builder', () => {
    // A property the schema offers but the builder refuses would fail every
    // call that used it; one the builder takes but the schema hides would
    // never be used. They must name the same arguments.
    const keys = (name: string) =>
      Object.keys((tool(name).inputSchema as { properties: object }).properties).sort();
    expect(keys('cloudflare_get')).toEqual(['account_id', 'path', 'query']);
    expect(keys('cloudflare_change')).toEqual(['account_id', 'body', 'method', 'path', 'query']);
    for (const name of ['cloudflare_get', 'cloudflare_change']) {
      expect(
        (tool(name).inputSchema as { additionalProperties?: unknown }).additionalProperties,
      ).toBe(false);
    }
  });

  it('does NOT bake the account param into tool schemas (the router injects it)', () => {
    for (const t of cloudflareConnector.tools) {
      const props = (t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      expect(props).not.toHaveProperty('account');
    }
  });

  it('keys the account on the whoami id, with the email as a label', () => {
    const extract = (cloudflareConnector.identity as { extract: (r: unknown) => unknown }).extract;
    expect(
      extract({ id: 'user:0123456789abcdef0123456789abcdef', email: 'a@example.com' }),
    ).toEqual({
      providerAccountId: 'user:0123456789abcdef0123456789abcdef',
      accountEmail: 'a@example.com',
    });
    expect(extract({ id: 'account:abc' })).toEqual({
      providerAccountId: 'account:abc',
      accountEmail: null,
    });
    expect(() => extract({ email: 'a@example.com' })).toThrow(/no id/);
    expect(() => extract(null)).toThrow(/no id/);
  });
});

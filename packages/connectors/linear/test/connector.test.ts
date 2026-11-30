import { describe, it, expect } from 'vitest';
import { ConnectorRegistry, upstreamToolName } from '@roster/connector-sdk';
import { linearConnector } from '../src/index';

describe('linear connector definition', () => {
  it('is a valid HTTP-injectable connector', () => {
    expect(linearConnector.id).toBe('linear');
    expect(linearConnector.upstream).toEqual({ kind: 'http', url: 'https://mcp.linear.app/mcp' });
    expect(linearConnector.authProviderId).toBe('linear');
  });

  it('registers cleanly in a registry', () => {
    const r = new ConnectorRegistry();
    r.register(linearConnector);
    expect(r.get('linear').displayName).toBe('Linear');
  });

  it('exposes a curated (not exhaustive) tool set, all linear_-prefixed', () => {
    const names = linearConnector.tools.map((t) => t.name);
    expect(names.length).toBeGreaterThanOrEqual(4);
    expect(names.length).toBeLessThan(15); // curated, never the whole surface
    for (const n of names) expect(n).toMatch(/^linear_/);
    expect(new Set(names).size).toBe(names.length); // unique
  });

  it('maps each Roster tool to an upstream tool name', () => {
    const map = Object.fromEntries(linearConnector.tools.map((t) => [t.name, upstreamToolName(t)]));
    expect(map['linear_list_issues']).toBe('list_issues');
    // Linear's write tools are upserts — `save_issue`, not `create_issue`.
    // Verified against the live upstream; see scripts/verify-linear-upstream.mjs.
    expect(map['linear_create_issue']).toBe('save_issue');
    // upstream names are un-prefixed
    for (const up of Object.values(map)) expect(up).not.toMatch(/^linear_/);
  });

  it('flags write tools as mutates (for server-side HITL later)', () => {
    const mutating = linearConnector.tools.filter((t) => t.mutates).map((t) => t.name);
    expect(mutating).toContain('linear_create_issue');
    expect(mutating).toContain('linear_create_comment');
    const reads = linearConnector.tools.filter((t) => !t.mutates).map((t) => t.name);
    expect(reads).toContain('linear_list_issues');
    expect(reads).toContain('linear_get_issue');
  });

  it('does NOT bake the account param into tool schemas (the router injects it)', () => {
    for (const t of linearConnector.tools) {
      const props = (t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      expect(props).not.toHaveProperty('account');
    }
  });
});

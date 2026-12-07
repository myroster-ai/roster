import { describe, it, expect } from 'vitest';
import { ConnectorRegistry, upstreamToolName } from '@roster/connector-sdk';
import { linearConnector } from '../src/index';
import fixture from './fixtures/upstream-tools.json';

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
    // Curated, never the whole surface: Linear's server lists about 100 tools,
    // most of them for its own app (notifications, customers, diffs, releases).
    // roster_call reaches the rest, always after asking.
    expect(names.length).toBeLessThan(50);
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

  const upstream = (
    fixture as {
      tools: Record<string, { properties: string[]; required: string[]; readOnly: boolean }>;
    }
  ).tools;

  it("maps only to tools on Linear's server", () => {
    // Linear's live tool list (fixtures/upstream-tools.json). Linear has no
    // delete for issues, projects, documents or milestones, so Roster cannot
    // offer one.
    for (const t of linearConnector.tools) {
      expect(upstream, t.name).toHaveProperty([upstreamToolName(t)]);
    }
  });

  it('treats as a read only what Linear itself labels read-only', () => {
    // A read runs without approval, on read-only accounts too. So a tool is a
    // read here only if Linear's own readOnlyHint says so; anything else must
    // ask. Re-fetch the fixture when Linear changes its tools.
    const reads = linearConnector.tools.filter((t) => !t.mutates);
    expect(reads.length).toBeGreaterThan(0);
    for (const t of reads) expect(upstream[upstreamToolName(t)]?.readOnly, t.name).toBe(true);
  });

  it('declares on each write only arguments Linear takes, and every one it requires', () => {
    for (const t of linearConnector.tools.filter((x) => x.mutates)) {
      const s = t.inputSchema as { properties: object; required?: string[] };
      const theirs = upstream[upstreamToolName(t)]!;
      for (const key of Object.keys(s.properties))
        expect(theirs.properties, `${t.name}.${key}`).toContain(key);
      for (const key of theirs.required)
        expect(s.required ?? [], `${t.name} requires ${key}`).toContain(key);
    }
  });

  it('makes every change to something that exists name it, and every delete destructive', () => {
    for (const t of linearConnector.tools.filter((x) => x.mutates)) {
      const required = (t.inputSchema as { required?: string[] }).required ?? [];
      if (/^linear_(update|delete)_/.test(t.name)) {
        expect(required, t.name).toContain('id');
        expect(t.destructive, t.name).toBe(true);
      }
      if (/^linear_create_/.test(t.name)) {
        const props = (t.inputSchema as { properties: Record<string, unknown> }).properties;
        expect('id' in props, t.name).toBe(false);
      }
    }
  });

  it('flags write tools as mutates (for server-side HITL later)', () => {
    const mutating = linearConnector.tools.filter((t) => t.mutates).map((t) => t.name);
    expect(mutating).toContain('linear_create_issue');
    expect(mutating).toContain('linear_create_comment');
    const reads = linearConnector.tools.filter((t) => !t.mutates).map((t) => t.name);
    expect(reads).toContain('linear_list_issues');
    expect(reads).toContain('linear_get_issue');
  });

  it('splits each Linear upsert into a create without id and an update that requires it', () => {
    // save_issue and save_document create without `id` and update with it.
    // The gateway refuses an undeclared argument and a missing required one on
    // a write, so these schemas are what keep a create from updating and an
    // update from creating.
    const byName = new Map(linearConnector.tools.map((t) => [t.name, t]));
    const schema = (name: string) =>
      byName.get(name)!.inputSchema as { properties: object; required?: string[] };
    for (const name of [
      'linear_create_issue',
      'linear_create_document',
      'linear_create_milestone',
      'linear_create_project',
      'linear_create_issue_label',
    ]) {
      expect(schema(name).properties, name).not.toHaveProperty('id');
    }
    for (const name of [
      'linear_update_issue',
      'linear_update_document',
      'linear_update_milestone',
      'linear_update_project',
    ]) {
      expect(schema(name).required, name).toContain('id');
    }
    expect(upstreamToolName(byName.get('linear_create_milestone')!)).toBe('save_milestone');
    expect(upstreamToolName(byName.get('linear_update_milestone')!)).toBe('save_milestone');
    expect(upstreamToolName(byName.get('linear_create_project')!)).toBe('save_project');
    expect(upstreamToolName(byName.get('linear_update_project')!)).toBe('save_project');
    expect(upstreamToolName(byName.get('linear_update_issue')!)).toBe('save_issue');
    expect(upstreamToolName(byName.get('linear_create_document')!)).toBe('save_document');
    expect(upstreamToolName(byName.get('linear_update_document')!)).toBe('save_document');
    // Posting an update can never edit one; that is linear_update_status_update.
    expect(schema('linear_create_status_update').properties).not.toHaveProperty('id');
  });

  it('describes a project link as Linear requires it: a url and a title', () => {
    const update = linearConnector.tools.find((t) => t.name === 'linear_update_project')!;
    const links = (update.inputSchema as { properties: Record<string, any> }).properties.links;
    expect(links.items.required).toEqual(['url', 'title']);
  });

  it('marks the updates as able to destroy, and the creates as only adding', () => {
    const writes = linearConnector.tools.filter((t) => t.mutates);
    expect(
      writes
        .filter((t) => t.destructive)
        .map((t) => t.name)
        .sort(),
    ).toEqual([
      'linear_delete_attachment',
      'linear_delete_comment',
      'linear_delete_status_update',
      'linear_update_comment',
      'linear_update_document',
      'linear_update_initiative',
      'linear_update_issue',
      'linear_update_issue_label',
      'linear_update_milestone',
      'linear_update_project',
      'linear_update_status_update',
    ]);
    expect(
      writes
        .filter((t) => !t.destructive)
        .map((t) => t.name)
        .sort(),
    ).toEqual([
      'linear_create_comment',
      'linear_create_document',
      'linear_create_initiative',
      'linear_create_issue',
      'linear_create_issue_label',
      'linear_create_milestone',
      'linear_create_project',
      'linear_create_status_update',
    ]);
  });

  it('offers the reads a workflow needs, none of which asks first', () => {
    const reads = linearConnector.tools.filter((t) => !t.mutates).map((t) => t.name);
    for (const name of [
      'linear_list_issue_statuses',
      'linear_list_documents',
      'linear_get_document',
      'linear_get_status_updates',
      'linear_get_project',
      'linear_list_milestones',
      'linear_get_milestone',
      'linear_list_cycles',
      'linear_list_issue_labels',
      'linear_list_users',
      'linear_list_comments',
    ]) {
      expect(reads).toContain(name);
    }
  });

  it('does NOT bake the account param into tool schemas (the router injects it)', () => {
    for (const t of linearConnector.tools) {
      const props = (t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      expect(props).not.toHaveProperty('account');
    }
  });
});

/**
 * Checks of a connector against its provider's recorded tool list.
 *
 * Each connector that forwards a provider's MCP tools keeps that provider's
 * `tools/list` as `test/fixtures/upstream-tools.json`, written by
 * `scripts/introspect-upstream.mjs` with `FIXTURE=` (CONTRIBUTING). These
 * functions return what is wrong, one line per problem, so a failing test
 * names every tool at once: assert the result `toEqual([])`.
 */

import { upstreamToolName, type ConnectorDefinition } from '@roster/connector-sdk';

/** One provider tool as the fixture records it: names and labels, no descriptions. */
export interface UpstreamFixtureTool {
  properties: string[];
  required: string[];
  /** The provider's own `annotations.readOnlyHint === true`. */
  readOnly: boolean;
}

export interface UpstreamFixture {
  _note?: string;
  tools: Record<string, UpstreamFixtureTool>;
}

/** Roster tools that map to a tool the provider's server does not have. */
export function unknownUpstreamTools(def: ConnectorDefinition, fixture: UpstreamFixture): string[] {
  return def.tools
    .filter((t) => !Object.hasOwn(fixture.tools, upstreamToolName(t)))
    .map((t) => `${t.name}: "${upstreamToolName(t)}" is not on ${def.displayName}'s server`);
}

/**
 * Reads the provider does not label read-only.
 *
 * A read runs without approval, on read-only accounts too, so a tool is a read
 * only if the provider labels it read-only, or it is named in `exceptions`
 * with the reason it cannot change anything. An exception that is no longer a
 * read, or that the provider now labels, is reported too: the list cannot
 * outlive its reasons.
 */
export function unlabelledReads(
  def: ConnectorDefinition,
  fixture: UpstreamFixture,
  exceptions: Readonly<Record<string, string>> = {},
): string[] {
  const problems: string[] = [];
  const reads = new Set(def.tools.filter((t) => t.mutates === false).map((t) => t.name));
  for (const t of def.tools) {
    if (!reads.has(t.name)) continue;
    const labelled = fixture.tools[upstreamToolName(t)]?.readOnly === true;
    const excepted = Object.hasOwn(exceptions, t.name);
    if (!labelled && !excepted) {
      problems.push(`${t.name}: a read that ${def.displayName} does not label read-only`);
    }
    if (labelled && excepted) {
      problems.push(`${t.name}: listed as an exception, but ${def.displayName} labels it now`);
    }
  }
  for (const name of Object.keys(exceptions)) {
    if (!reads.has(name)) problems.push(`${name}: listed as an exception, but is not a read`);
  }
  return problems;
}

/**
 * Writes whose arguments differ from the provider's: one it does not take, or
 * one it requires that the write leaves optional.
 *
 * Only for writes that forward their arguments as they are. A write that
 * builds the provider's arguments itself (`upstreamArgs`, as Cloudflare's
 * `execute` script) is checked by its own tests.
 */
export function mismatchedWriteArguments(
  def: ConnectorDefinition,
  fixture: UpstreamFixture,
): string[] {
  const problems: string[] = [];
  for (const t of def.tools.filter((x) => x.mutates !== false)) {
    const theirs = fixture.tools[upstreamToolName(t)];
    if (!theirs) continue; // unknownUpstreamTools reports it
    const schema = t.inputSchema as { properties?: object; required?: string[] };
    for (const p of Object.keys(schema.properties ?? {})) {
      if (!theirs.properties.includes(p))
        problems.push(`${t.name}.${p}: not taken by the provider`);
    }
    for (const r of theirs.required) {
      if (!(schema.required ?? []).includes(r)) problems.push(`${t.name}: does not require ${r}`);
    }
  }
  return problems;
}

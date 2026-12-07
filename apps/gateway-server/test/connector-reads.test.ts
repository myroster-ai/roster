/**
 * Every bundled connector's reads are checked against something outside Roster.
 *
 * A read runs without approval, on read-only accounts too (ROSTER-4). A
 * connector that forwards a provider's MCP tools records the provider's tool
 * list as a fixture, and each of its reads must carry the provider's
 * read-only label there, or be a named exception. A connector whose reads are
 * Roster's own code has no label to check, so it must name the test that shows
 * its reads send nothing that changes anything. A new connector fails here
 * until it has one or the other.
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { READS_CLOUDFLARE_DOES_NOT_LABEL } from '@roster/connector-cloudflare';
import { unknownUpstreamTools, unlabelledReads, type UpstreamFixture } from '@roster/testkit';
import { BUNDLED_CONNECTORS } from '../src/bundled-connectors.js';

const ROOT = resolve(import.meta.dirname, '../../..');

/** Reads a provider does not label read-only, with why each cannot change anything. */
const EXCEPTIONS: Record<string, Readonly<Record<string, string>>> = {
  cloudflare: READS_CLOUDFLARE_DOES_NOT_LABEL,
};

/** For a connector whose reads are Roster's own code: the test that pins them. */
const OWN_READS_TEST: Record<string, { file: string; title: string }> = {
  gmail: {
    file: 'packages/connectors/gmail/test/adapter.test.ts',
    title: 'sends nothing but GET for every read',
  },
};

describe.each(BUNDLED_CONNECTORS.map((def) => [def.id, def] as const))('%s', (id, def) => {
  if (def.upstream.kind === 'adapter') {
    it('names the test that shows its reads only read', () => {
      const own = OWN_READS_TEST[id];
      expect(own, `${id}: add it to OWN_READS_TEST`).toBeDefined();
      expect(readFileSync(resolve(ROOT, own!.file), 'utf8')).toContain(`'${own!.title}'`);
    });
    return;
  }

  const path = resolve(ROOT, `packages/connectors/${id}/test/fixtures/upstream-tools.json`);

  it('records its provider’s tool list', () => {
    expect(existsSync(path), `${path}: see CONTRIBUTING, FIXTURE=`).toBe(true);
  });

  it('maps only to tools on the provider’s server, and reads only what it labels read-only', () => {
    const fixture = JSON.parse(readFileSync(path, 'utf8')) as UpstreamFixture;
    expect(unknownUpstreamTools(def, fixture)).toEqual([]);
    expect(unlabelledReads(def, fixture, EXCEPTIONS[id])).toEqual([]);
  });
});

it('keeps exceptions only for connectors that are bundled', () => {
  const ids = BUNDLED_CONNECTORS.map((d) => d.id);
  for (const id of [...Object.keys(EXCEPTIONS), ...Object.keys(OWN_READS_TEST)]) {
    expect(ids).toContain(id);
  }
});

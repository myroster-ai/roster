/**
 * Every connector must be redactable.
 *
 * The first version of this suite passed while leaving every Linear OAuth token
 * unredacted. The canaries had been INVENTED to match the regex under test —
 * `lin_oauth_…`, a shape Linear does not issue — so it validated the pattern
 * against its own assumption and proved nothing.
 *
 * The canaries below are built from shapes read off live credentials
 * (decrypted from storage, inspected by character class only, never logged).
 * When adding a connector, derive its canaries from a real token's shape: a
 * canary built from a guess is worse than none, because it reports green.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ConnectorRegistry } from '@roster/connector-sdk';
import {
  redactSecrets,
  scanForSecrets,
  registerSecretPattern,
  resetSecretPatterns,
} from '@roster/redaction';
import { linearConnector } from '../src/index';

const registry = new ConnectorRegistry();
registry.register(linearConnector);

/**
 * Synthetic tokens matching the OBSERVED shapes. Never real credentials — the
 * UUID here is deliberately not a real Linear user id.
 */
const CANARIES: Record<string, string[]> = {
  linear: [
    // Personal API key: `lin_api_` + 40 alphanumerics.
    'lin_api_0Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9Jj0Kk1Ll2Mm',
    // OAuth access: 86 chars, `<hex-uuid>:<segment>:<segment>`.
    //
    // Two things here are load-bearing. The SECOND colon: a canary without it
    // passes against a pattern that cannot match a real token. And the HEX
    // LETTERS in the uuid: an all-numeric uuid was used first, and a pattern
    // declaring `[0-9]{8}` instead of `[0-9a-f]{8}` passed against it while
    // failing on every real token — the same blind spot this file exists for.
    'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d:AaA9AAaaAa99aAa-:AAAaa9aAAAAAaaAaaaa9A99aA9AaAaAa',
    // OAuth refresh: same shape, with `_` in the tail.
    'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d:AaA9AAaaAa99aAa-:aA99aaAAAAAaAA9A9aaaA_AaAAaa-99A',
  ],
};

describe('connector redaction conformance', () => {
  // Registration mutates module-level state in @roster/redaction, which vitest
  // shares across files in a worker. Reset on both sides so this suite neither
  // inherits stray patterns nor leaks its own.
  beforeAll(() => {
    resetSecretPatterns();
    for (const def of registry.list()) {
      for (const p of def.secretPatterns ?? []) registerSecretPattern(p);
    }
  });
  afterAll(() => resetSecretPatterns());

  for (const def of registry.list()) {
    describe(def.id, () => {
      it('declares at least one pattern, each with the g flag', () => {
        expect(
          def.secretPatterns?.length,
          `"${def.id}" declares no secretPatterns`,
        ).toBeGreaterThan(0);
        for (const p of def.secretPatterns ?? []) {
          expect(p.re.global, `pattern "${p.name}" must use the g flag`).toBe(true);
        }
      });

      it('has canaries, so the patterns are actually exercised', () => {
        expect(CANARIES[def.id], `add canary tokens for "${def.id}"`).toBeDefined();
        expect(CANARIES[def.id]?.length).toBeGreaterThan(0);
      });

      it('redacts every declared token shape', () => {
        for (const canary of CANARIES[def.id] ?? []) {
          const line = `upstream error for alias "business": {"message":"bad token ${canary}"}`;
          const red = redactSecrets(line);
          expect(red, `canary not redacted: ${canary.slice(0, 12)}…`).not.toContain(canary);
          expect(red).toContain('[REDACTED]');
          expect(scanForSecrets(canary).length).toBeGreaterThan(0);
        }
      });

      it('redacts the WHOLE token, not a prefix of it', () => {
        // A pattern matching only part of a token leaks the remainder. That is
        // exactly how the OAuth shape slipped through: the old regex stopped at
        // the first character outside its class.
        for (const canary of CANARIES[def.id] ?? []) {
          const hits = scanForSecrets(canary);
          // Exactly one hit: two adjacent partial matches could otherwise cover
          // the token between them and look correct from [0] alone.
          expect(hits, `expected one match for ${canary.slice(0, 12)}…`).toHaveLength(1);
          expect(hits[0]?.value, `partial match on ${canary.slice(0, 12)}…`).toBe(canary);
        }
      });
    });
  }

  it('leaves an ordinary UUID alone', () => {
    // The OAuth pattern anchors on a UUID; without the colon-plus-tail
    // requirement it would blank out every account id in the logs.
    const line = 'owner a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d listed 3 accounts';
    expect(redactSecrets(line)).toBe(line);
  });

  it('leaves a UUID followed by ordinary colon-delimited text alone', () => {
    // A {20,} tail floor redacted this; the real tail is 49 chars, so the floor
    // is 40. Over-redaction is not harmless — it removes the account ids you
    // need to read a log.
    const line = 'cache key a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d:workspace-prod-us-east-1 hit';
    expect(redactSecrets(line)).toBe(line);
  });

  it('scans correctly even when a caller has dirtied a pattern object', () => {
    // matchAll honours lastIndex, so a shared g-flag RegExp that someone called
    // .test() on would make scanForSecrets miss a token at the start of the
    // string — silently, in the one function whose job is finding leaks.
    const pattern = linearConnector.secretPatterns?.[0];
    const canary = CANARIES.linear?.[0] as string;
    pattern?.re.test(`${canary} ${canary}`); // advance lastIndex on the shared object
    expect(scanForSecrets(canary).map((h) => h.value)).toContain(canary);
  });
});

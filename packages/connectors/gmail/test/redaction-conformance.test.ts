/**
 * Gmail token redaction.
 *
 * A WARNING THIS FILE HAS TO CARRY. The Linear conformance suite says a canary
 * built from a guess is worse than none, because it reports green — and that is
 * precisely the situation here. Linear's canaries were eventually derived from
 * real decrypted credentials. These are derived from Google's documented and
 * long-observed token shapes, because no Roster-issued Google credential exists
 * yet.
 *
 * So this suite proves the patterns are internally consistent and do not
 * over-match. It does NOT prove they match a real Google token. The first time
 * an account connects, compare a live credential against these shapes by
 * character class and update both together.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  redactSecrets,
  scanForSecrets,
  registerSecretPattern,
  registeredPatternNames,
  resetSecretPatterns,
} from '@roster/redaction';
import { gmailConnector } from '../src/index';

/** Synthetic. Structure copied from the documented shapes; contents invented. */
const CANARIES = [
  // Access token: `ya29.` + a long opaque base64url-ish tail.
  'ya29.a0AfB_byC9xQ2vK-3LmN4pQrS5tUvW6xYz7AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
  // Refresh token: `1//` + a long opaque tail. The double slash is the whole
  // signature of this shape, and a pattern that forgot to escape it would match
  // nothing at all.
  '1//0gAbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdEfGhIj',
];

describe('gmail redaction conformance', () => {
  // Registration mutates module-level state shared across files in a vitest
  // worker. Reset both sides so this suite neither inherits nor leaks patterns.
  beforeAll(() => {
    resetSecretPatterns();
    for (const p of gmailConnector.secretPatterns ?? []) registerSecretPattern(p);
  });
  afterAll(() => resetSecretPatterns());

  it('declares both token shapes, each with the g flag', () => {
    // Two, not one. Linear declared a single shape and left every OAuth token
    // in the clear while its suite passed.
    const patterns = gmailConnector.secretPatterns ?? [];
    expect(patterns).toHaveLength(2);
    for (const p of patterns) expect(p.re.global, `pattern "${p.name}"`).toBe(true);
  });

  it('adds no SECOND matcher for a shape redaction already knows', () => {
    // The connector declares the same names and expressions as the built-ins,
    // so registration is a no-op. Under different names both would match every
    // Google token, and a partial match could then hide behind a complete one
    // in the whole-token check below — the failure that check exists to catch.
    const names = registeredPatternNames();
    for (const p of gmailConnector.secretPatterns ?? []) {
      expect(
        names.filter((n) => n === p.name),
        `duplicate matcher for ${p.name}`,
      ).toHaveLength(1);
    }
  });

  it('redacts every declared shape out of an error line', () => {
    for (const canary of CANARIES) {
      const line = `upstream 401 for alias "work": {"error":"invalid token ${canary}"}`;
      const red = redactSecrets(line);
      expect(red, `not redacted: ${canary.slice(0, 8)}…`).not.toContain(canary);
      expect(red).toContain('[REDACTED]');
    }
  });

  it('redacts the WHOLE token rather than a prefix', () => {
    // A class that stops one character early leaks the remainder, which is how
    // Linear's OAuth tokens escaped: the pattern matched, just not all of it.
    for (const canary of CANARIES) {
      const hits = scanForSecrets(canary);
      expect(hits, `expected one match for ${canary.slice(0, 8)}…`).toHaveLength(1);
      expect(hits[0]?.value, `partial match on ${canary.slice(0, 8)}…`).toBe(canary);
    }
  });

  it('catches a token mid-line, not only at the start', () => {
    const line = `refresh failed: ${CANARIES[1]} rejected`;
    expect(redactSecrets(line)).not.toContain(CANARIES[1]);
  });

  it('leaves ordinary log text alone', () => {
    // Over-redaction is not free: it removes the ids needed to read a log.
    for (const line of [
      'connected gmail alias "work" for owner a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
      'GET https://gmailmcp.googleapis.com/mcp/v1 -> 200 in 84ms',
      'thread 18f2a9c4b1d0e5 has 3 messages',
    ]) {
      expect(redactSecrets(line)).toBe(line);
    }
  });

  it('does not redact a bare version-like "1//" with nothing behind it', () => {
    // The {20,} floor is what stops the refresh pattern firing on ordinary text
    // containing a double slash.
    const line = 'rate limit 1//5 per second';
    expect(redactSecrets(line)).toBe(line);
  });

  it('scans correctly when a caller has dirtied a shared pattern object', () => {
    // matchAll honours lastIndex, so a g-flag RegExp someone called .test() on
    // would silently miss a token at offset 0 — in the one function whose job
    // is finding leaks.
    const pattern = gmailConnector.secretPatterns?.[0];
    const canary = CANARIES[0] as string;
    pattern?.re.test(`${canary} ${canary}`);
    expect(scanForSecrets(canary).map((h) => h.value)).toContain(canary);
  });
});

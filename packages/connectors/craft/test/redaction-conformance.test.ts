/**
 * Craft tokens must never reach a log.
 *
 * The canaries are synthetic, built to the shapes read off live tokens on
 * 2026-12-01 (by character class only, never logged). See the Linear suite for
 * why a canary invented to fit the pattern is worse than none.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  redactSecrets,
  scanForSecrets,
  registerSecretPattern,
  resetSecretPatterns,
} from '@roster/redaction';
import { craftConnector } from '../src/index';

/** `n` characters cycling through `alphabet`: deterministic, and not a real token. */
const fill = (alphabet: string, n: number) =>
  Array.from({ length: n }, (_, i) => alphabet[(i * 7) % alphabet.length]).join('');
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const B64URL = `${ALNUM}-_`;

/** Access: an ES256 JWT, segments of 56/423/86 characters. */
const ACCESS = `eyJ${fill(B64URL, 53)}.${fill(B64URL, 423)}.${fill(B64URL, 86)}`;
/** Refresh: 180 alphanumerics, no prefix, no separators. */
const REFRESH = fill(ALNUM, 180);

describe('craft redaction', () => {
  beforeAll(() => {
    resetSecretPatterns();
    for (const p of craftConnector.secretPatterns ?? []) registerSecretPattern(p);
  });
  afterAll(() => resetSecretPatterns());

  it('declares its patterns with the g flag', () => {
    expect(craftConnector.secretPatterns?.length).toBeGreaterThan(0);
    for (const p of craftConnector.secretPatterns ?? []) expect(p.re.global).toBe(true);
  });

  for (const [label, token] of [
    ['access token (built-in jwt pattern)', ACCESS],
    ['refresh token', REFRESH],
  ] as const) {
    it(`redacts the whole ${label}, exactly once`, () => {
      const line = `upstream error for alias "studio": {"message":"bad token ${token}"}`;
      const red = redactSecrets(line);
      expect(red).not.toContain(token);
      expect(red).toContain('[REDACTED]');
      const hits = scanForSecrets(token);
      expect(hits).toHaveLength(1);
      expect(hits[0]?.value).toBe(token);
    });
  }

  it('leaves ordinary text, ids and UUIDs alone', () => {
    const line =
      'space 0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d block 7F3k9QzLp2 ' +
      `doc ${fill(ALNUM, 64)} listed 3 documents`;
    expect(redactSecrets(line)).toBe(line);
  });

  it('does not half-mask a longer run of letters and digits', () => {
    const blob = fill(ALNUM, 400);
    expect(scanForSecrets(blob)).toHaveLength(0);
  });
});

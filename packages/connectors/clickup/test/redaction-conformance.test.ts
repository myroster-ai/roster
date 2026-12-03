/**
 * ClickUp tokens must never reach a log.
 *
 * The canaries are synthetic, built to the shape read off a live access token
 * on 2026-12-03 (by length and character class only, never logged): an
 * encrypted JWT in five parts of 52, 0, 16, 359 and 22 characters. The header
 * is the real one, which is public: base64url of
 * {"alg":"dir","enc":"A256GCM","kid":"1"}.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  redactSecrets,
  scanForSecrets,
  registerSecretPattern,
  resetSecretPatterns,
} from '@roster/redaction';
import { clickupConnector } from '../src/index';

const HEADER = Buffer.from('{"alg":"dir","enc":"A256GCM","kid":"1"}').toString('base64url');
/** A deterministic base64url run of `n` characters, mixed case, digits, `-` and `_`. */
const run = (n: number, seed: number) => {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  return Array.from({ length: n }, (_, i) => abc[(i * 7 + seed * 13) % 64]).join('');
};
const CANARIES = [
  `${HEADER}..${run(16, 1)}.${run(359, 2)}.${run(22, 3)}`,
  `${HEADER}..${run(16, 4)}.${run(360, 5)}.${run(22, 6)}`,
  `${HEADER}..${run(16, 7)}.${run(300, 8)}.${run(22, 9)}`,
];

describe('clickup redaction', () => {
  beforeAll(() => {
    resetSecretPatterns();
    for (const p of clickupConnector.secretPatterns ?? []) registerSecretPattern(p);
  });
  afterAll(() => resetSecretPatterns());

  it('builds canaries to the observed shape', () => {
    expect(HEADER).toHaveLength(52);
    expect(CANARIES[0]!.split('.').map((p) => p.length)).toEqual([52, 0, 16, 359, 22]);
    expect(CANARIES[0]).toHaveLength(453);
  });

  it('declares its patterns with the g flag', () => {
    expect(clickupConnector.secretPatterns?.length).toBeGreaterThan(0);
    for (const p of clickupConnector.secretPatterns ?? []) expect(p.re.global).toBe(true);
  });

  it('redacts the whole token, exactly once', () => {
    for (const token of CANARIES) {
      const line = `upstream error for alias "work": {"message":"bad token ${token}"}`;
      const red = redactSecrets(line);
      expect(red).not.toContain(token);
      expect(red).toContain('[REDACTED]');
      for (const part of token.split('.').filter((p) => p.length >= 16)) {
        expect(red).not.toContain(part);
      }
      const hits = scanForSecrets(token);
      expect(hits).toHaveLength(1);
      expect(hits[0]?.value).toBe(token);
    }
  });

  it('is not caught by the generic jwt pattern alone, which is why ClickUp declares one', () => {
    resetSecretPatterns();
    expect(redactSecrets(CANARIES[0]!)).toBe(CANARIES[0]);
    for (const p of clickupConnector.secretPatterns ?? []) registerSecretPattern(p);
  });

  it('masks the whole token after Bearer', () => {
    for (const token of CANARIES) {
      const red = redactSecrets(`Authorization: Bearer ${token}`);
      for (const part of token.split('.').filter((p) => p.length >= 16)) {
        expect(red).not.toContain(part);
      }
    }
  });

  it('leaves ClickUp ids, URLs and ordinary dotted text alone', () => {
    for (const line of [
      'task 86c1abcde in list 901512345678 of workspace 90123456789',
      'https://app.clickup.com/90123456789/t/86c1abcde',
      'version stable-20261201-f1dafe0 of clickup-mcp-server',
      'a.b.c.d.e and eyJ.short.parts.only.here',
    ]) {
      expect(redactSecrets(line)).toBe(line);
    }
  });

  it('stays fast on text built to make this pattern backtrack', () => {
    // Each shape almost matches: a header and an empty key part with no IV, a
    // run that never reaches its dots, and token-looking runs that start
    // mid-run, where the pattern may not begin.
    for (const crafted of [
      `${'eyJaaaaaaaaaaaa..'.repeat(6_000)}`,
      `eyJ${'a'.repeat(100_000)}`,
      `.${'eyJaaaaaaaaaaaa..aaaaaaaaaaaaa.'.repeat(3_000)}`,
      '-eyJ'.repeat(25_000),
    ]) {
      const started = performance.now();
      redactSecrets(crafted);
      expect(performance.now() - started).toBeLessThan(100);
    }
  });
});

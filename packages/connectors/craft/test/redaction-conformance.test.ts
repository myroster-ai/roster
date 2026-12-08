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

  it('redacts the whole access token, exactly once (built-in jwt pattern)', () => {
    const line = `upstream error for alias "studio": {"message":"bad token ${ACCESS}"}`;
    const red = redactSecrets(line);
    expect(red).not.toContain(ACCESS);
    expect(red).toContain('[REDACTED]');
    const hits = scanForSecrets(ACCESS);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.value).toBe(ACCESS);
  });

  it('redacts the refresh token wherever it is labelled as one, exactly once', () => {
    for (const line of [
      `{"access_token":"x","refresh_token":"${REFRESH}","expires_in":3600}`,
      `{"refresh_token": "${REFRESH}"}`,
      // JSON inside a JSON string, as an error body quoted in a log line.
      `{"body":"{\\"refresh_token\\":\\"${REFRESH}\\"}"}`,
      `grant_type=refresh_token&refresh_token=${REFRESH}&client_id=c`,
    ]) {
      const red = redactSecrets(line);
      expect(red, line).not.toContain(REFRESH);
      expect(red, line).toContain('[REDACTED]');
      const hits = scanForSecrets(line);
      expect(hits, line).toHaveLength(1);
      expect(hits[0]?.value).toBe(REFRESH);
    }
  });

  it('leaves ordinary text, ids and UUIDs alone', () => {
    const line =
      'space 0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d block 7F3k9QzLp2 ' +
      `doc ${fill(ALNUM, 64)} listed 3 documents`;
    expect(redactSecrets(line)).toBe(line);
  });

  it('leaves data of the same shape alone, in any app’s results', () => {
    // Redaction runs over every connector's tool results. A signed link, a hex
    // digest or a base64 blob must reach the assistant intact.
    const hex = fill('0123456789abcdef', 192);
    for (const text of [
      REFRESH,
      `https://files.example.com/a.png?sig=${hex}&exp=1`,
      `{"data":"${fill(ALNUM, 180)}"}`,
      fill(ALNUM, 1000),
    ]) {
      expect(redactSecrets(text)).toBe(text);
    }
  });

  it('stays linear on long runs of whitespace', () => {
    // With `\s*` in the lookbehind, 100 KB of spaces took about 6 seconds.
    const text = `${' '.repeat(200_000)}refresh_token=${REFRESH}`;
    const start = performance.now();
    expect(scanForSecrets(text)).toHaveLength(1);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

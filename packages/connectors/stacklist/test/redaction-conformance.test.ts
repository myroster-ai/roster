/**
 * Stacklist tokens must never reach a log.
 *
 * The canaries are synthetic, built to the shapes read off live tokens on
 * 2026-12-08 (by character class only, never logged). See the Linear suite for
 * why a canary invented to fit the pattern is worse than none.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  redactSecrets,
  scanForSecrets,
  registerSecretPattern,
  resetSecretPatterns,
} from '@roster/redaction';
import { craftConnector } from '@roster/connector-craft';
import { stacklistConnector } from '../src/index';

/** `n` characters cycling through `alphabet`: deterministic, and not a real token. */
const fill = (alphabet: string, n: number) =>
  Array.from({ length: n }, (_, i) => alphabet[(i * 7) % alphabet.length]).join('');
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const B64URL = `${ALNUM}-_`;
const LOWER = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** Access: a JWT, segments of 70/867/43 characters. */
const ACCESS = `eyJ${fill(B64URL, 67)}.${fill(B64URL, 867)}.${fill(B64URL, 43)}`;
/** Refresh: 12 characters of [a-z0-9], no prefix, no separators. */
const REFRESH = fill(LOWER, 12);

describe('stacklist redaction', () => {
  beforeAll(() => {
    resetSecretPatterns();
    for (const p of stacklistConnector.secretPatterns ?? []) registerSecretPattern(p);
  });
  afterAll(() => resetSecretPatterns());

  it('declares its patterns with the g flag', () => {
    expect(stacklistConnector.secretPatterns?.length).toBeGreaterThan(0);
    for (const p of stacklistConnector.secretPatterns ?? []) expect(p.re.global).toBe(true);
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

  it('leaves the same shape alone where it is not labelled a refresh token', () => {
    // Twelve lowercase letters and digits is an id, a slug or a word: redaction
    // runs over every tool result, and those must reach the assistant intact.
    for (const text of [
      REFRESH,
      `stack ${REFRESH} has 3 cards`,
      `{"slug":"${REFRESH}","id":"${fill(LOWER, 12)}"}`,
      'grant_type=refresh_token&client_id=c',
    ]) {
      expect(redactSecrets(text)).toBe(text);
    }
  });

  it('matches a refresh token once even with Craft’s pattern registered too', () => {
    // Both connectors are bundled, so both patterns run on every line.
    for (const p of craftConnector.secretPatterns ?? []) registerSecretPattern(p);
    const line = `{"refresh_token":"${REFRESH}"}`;
    expect(scanForSecrets(line)).toHaveLength(1);
    const long = fill(ALNUM, 180);
    expect(scanForSecrets(`{"refresh_token":"${long}"}`)).toHaveLength(1);
  });
});

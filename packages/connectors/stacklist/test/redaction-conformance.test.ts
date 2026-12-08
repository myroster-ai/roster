/**
 * Stacklist tokens must never reach a log.
 *
 * The canaries are synthetic: a JWT for the access token, and opaque strings
 * across the length range the refresh pattern accepts. See the Linear suite for
 * why a canary invented to fit the pattern is worse than none. How this pattern
 * behaves next to every other bundled connector's is checked in the gateway's
 * `secret-patterns.test.ts`.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  redactSecrets,
  scanForSecrets,
  registerSecretPattern,
  resetSecretPatterns,
} from '@roster/redaction';
import { stacklistConnector } from '../src/index';

/** `n` characters cycling through `alphabet`: deterministic, and not a real token. */
const fill = (alphabet: string, n: number) =>
  Array.from({ length: n }, (_, i) => alphabet[(i * 7) % alphabet.length]).join('');
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const B64URL = `${ALNUM}-_`;
const LOWER = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** A JWT: header, payload and signature in base64url. */
const ACCESS = `eyJ${fill(B64URL, 40)}.${fill(B64URL, 400)}.${fill(B64URL, 43)}`;
/** Refresh tokens across the accepted range, in both character mixes. */
const REFRESHES = [fill(LOWER, 8), fill(LOWER, 12), fill(B64URL, 40), fill(ALNUM, 64)];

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

  it('redacts a refresh token wherever it is labelled as one, exactly once', () => {
    for (const refresh of REFRESHES) {
      for (const line of [
        `{"access_token":"x","refresh_token":"${refresh}","expires_in":3600}`,
        `{"refresh_token": "${refresh}"}`,
        // Pretty-printed, as JSON.stringify(value, null, 2) writes it.
        `{\n  "refresh_token":\t"${refresh}"\n}`,
        // JSON inside a JSON string, as an error body quoted in a log line.
        `{"body":"{\\"refresh_token\\":\\"${refresh}\\"}"}`,
        `grant_type=refresh_token&refresh_token=${refresh}&client_id=c`,
      ]) {
        const red = redactSecrets(line);
        expect(red, line).not.toContain(refresh);
        expect(red, line).toContain('[REDACTED]');
        const hits = scanForSecrets(line);
        expect(hits, line).toHaveLength(1);
        expect(hits[0]?.value).toBe(refresh);
      }
    }
  });

  it('leaves the same shapes alone where they are not labelled a refresh token', () => {
    // A short run of letters and digits is an id, a slug or a word: redaction
    // runs over every tool result, and those must reach the assistant intact.
    const id = fill(LOWER, 12);
    for (const text of [
      id,
      `stack ${id} has 3 cards`,
      `{"slug":"${id}","id":"${fill(LOWER, 20)}"}`,
      'grant_type=refresh_token&client_id=c',
    ]) {
      expect(redactSecrets(text)).toBe(text);
    }
  });

  it('leaves a labelled value that runs on with ":" or "." to its own provider', () => {
    // Notion's, Linear's and Cloudflare's tokens are `<id>:<secret>…`. Masking
    // only the part before the first `:` would hide the prefix their own
    // patterns look for and leave the secret parts in the clear.
    for (const value of [
      `${fill(LOWER, 12)}:${fill(ALNUM, 24)}`,
      `${fill(LOWER, 12)}.${fill(ALNUM, 24)}`,
    ]) {
      expect(scanForSecrets(`{"refresh_token":"${value}"}`)).toHaveLength(0);
    }
  });

  it('stays linear on long runs of whitespace', () => {
    // With `\s*` in the lookbehind, 100 KB of spaces took about 7 seconds.
    const text = `${' '.repeat(200_000)}refresh_token=${fill(LOWER, 12)}`;
    const start = performance.now();
    expect(scanForSecrets(text)).toHaveLength(1);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

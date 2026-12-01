/**
 * Notion tokens must never reach a log.
 *
 * The canaries are synthetic, built to the shape read off two live access and
 * two live refresh tokens on 2026-12-01 (by character class only, never
 * logged): `<user uuid>:<16 characters>:<32 characters>`, mostly alphanumeric.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  redactSecrets,
  scanForSecrets,
  registerSecretPattern,
  resetSecretPatterns,
} from '@roster/redaction';
import { notionConnector } from '../src/index';

const UUID = '3c1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const CANARIES = [
  // Access and refresh share the shape. Hex letters in the uuid and mixed case
  // in the tail are deliberate: a canary of digits only would pass a pattern
  // that cannot match a real token.
  `${UUID}:Ab3dEf7hIj1lMn5p:Qr9tUv3xYz7bCd1fGh5jKl9nOp3rSt7v`,
  `${UUID}:zY8wVu2sRq6oNm0k:Jh4fEd8bAz2xWv6tSr0pOn4lKj8hGf2d`,
  // A refresh token from a refresh carried `_` in its tail. A tail class
  // without it stopped at that character and left the rest in the clear.
  `${UUID}:Kp2rTv_xZb4dFh6j:Lm8nPq0sUw_yAc2eGi4kMo6qSu8wYa0c`,
  `${UUID}:Ce3gIk-oQs5uWy7a:Bd9fHj1lNp-rTv3xZb5dFh7jLn9pRt1v`,
];

describe('notion redaction', () => {
  beforeAll(() => {
    resetSecretPatterns();
    for (const p of notionConnector.secretPatterns ?? []) registerSecretPattern(p);
  });
  afterAll(() => resetSecretPatterns());

  it('declares its patterns with the g flag', () => {
    expect(notionConnector.secretPatterns?.length).toBeGreaterThan(0);
    for (const p of notionConnector.secretPatterns ?? []) expect(p.re.global).toBe(true);
  });

  it('redacts the whole token, exactly once', () => {
    for (const token of CANARIES) {
      expect(token).toHaveLength(86);
      const line = `upstream error for alias "studio": {"message":"bad token ${token}"}`;
      const red = redactSecrets(line);
      expect(red).not.toContain(token);
      expect(red).toContain('[REDACTED]');
      const hits = scanForSecrets(token);
      expect(hits).toHaveLength(1);
      expect(hits[0]?.value).toBe(token);
    }
  });

  it('masks the whole token after Bearer, secret parts included', () => {
    for (const token of CANARIES) {
      const red = redactSecrets(`Authorization: Bearer ${token}`);
      for (const part of token.split(':')) expect(red).not.toContain(part);
    }
  });

  it('leaves a bare UUID, and a UUID followed by ordinary words, alone', () => {
    for (const line of [
      `user ${UUID} connected workspace Studio`,
      `cache ${UUID}:workspace:prod-us-east-1 hit`,
    ]) {
      expect(redactSecrets(line)).toBe(line);
    }
  });
});

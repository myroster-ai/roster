/**
 * Cloudflare tokens must be redactable.
 *
 * The canaries are built from the shape read off a live grant (decrypted from
 * storage, inspected by character class and length only, never logged): three
 * parts joined by colons, a 32-hex user id, a 16-character base64url grant
 * id and a 32-character base64url secret. Access and refresh tokens share it. See
 * packages/connectors/linear/test/redaction-conformance.test.ts for why a
 * canary built from a guess is worse than none.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  redactSecrets,
  scanForSecrets,
  registerSecretPattern,
  resetSecretPatterns,
} from '@roster/redaction';
import { cloudflareConnector } from '../src/index';

/** Synthetic, in the observed shape. Not real credentials. */
const CANARIES = [
  // Access token: the secret carries `_` and `-`.
  '0a1b2c3d4e5f60718293a4b5c6d7e8f9:Ab3dEf6hIj9lMn2p:Aa9_Bb8-Cc7Dd6Ee5Ff4Gg3Hh2Ii1Jj0K',
  // Refresh token: letters and digits only.
  '0a1b2c3d4e5f60718293a4b5c6d7e8f9:Qr5tUv8xYz1bCd4f:Kk9Ll8Mm7Nn6Oo5Pp4Qq3Rr2Ss1Tt0UuV',
  // A grant id with `_` in it, as the second live grant had.
  'f9e8d7c6b5a4938271605f4e3d2c1b0a:Wx_2Yz5Ab8Cd1Ef4:Mm3Nn2Oo1Pp0Qq9Rr8Ss7Tt6Uu5Vv4WwX',
  // A secret that ENDS in `-`, where a trailing `\b` would fail to match.
  '0a1b2c3d4e5f60718293a4b5c6d7e8f9:Ab3dEf6hIj9lMn2p:Aa9Bb8Cc7Dd6Ee5Ff4Gg3Hh2Ii1Jj0K-',
];

describe('cloudflare redaction conformance', () => {
  beforeAll(() => {
    resetSecretPatterns();
    for (const p of cloudflareConnector.secretPatterns ?? []) registerSecretPattern(p);
  });
  afterAll(() => resetSecretPatterns());

  it('declares at least one pattern, each with the g flag', () => {
    expect(cloudflareConnector.secretPatterns?.length).toBeGreaterThan(0);
    for (const p of cloudflareConnector.secretPatterns ?? []) expect(p.re.global).toBe(true);
  });

  it('redacts every observed token shape, in the places a token turns up', () => {
    for (const canary of CANARIES) {
      for (const line of [
        `upstream error for alias "main": {"message":"bad token ${canary}"}`,
        `Authorization: Bearer ${canary}`,
        `refresh_token=${canary}&grant_type=refresh_token`,
      ]) {
        const red = redactSecrets(line);
        expect(red, `not redacted: ${canary.slice(0, 12)}…`).not.toContain(canary);
        expect(red).toContain('[REDACTED]');
      }
    }
  });

  it('redacts the WHOLE token, not a prefix of it', () => {
    for (const canary of CANARIES) {
      const hits = scanForSecrets(canary);
      expect(hits, `expected one match for ${canary.slice(0, 12)}…`).toHaveLength(1);
      expect(hits[0]?.value).toBe(canary);
    }
  });

  it('leaves the ids Cloudflare returns alone', () => {
    // Account, zone and script ids are 32 hex, and paths and whoami ids put
    // them next to colons. None of these may be blanked out of a log.
    for (const line of [
      'account 9b1f0c2d3e4a5b6c7d8e9f0a1b2c3d4e has 42 zones',
      'whoami id user:0123456789abcdef0123456789abcdef',
      'zone 0123456789abcdef0123456789abcdef:dns_records listed',
      'etag a44eac1a9094130046d7b55302dec9db23b11f420928affdb0d9917329571da9',
    ]) {
      expect(redactSecrets(line)).toBe(line);
    }
  });
});

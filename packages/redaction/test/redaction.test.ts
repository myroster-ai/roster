import { describe, it, expect } from 'vitest';
import { scanForSecrets, redactSecrets, maskEmail, assertNoSecrets } from '../src/index';

const CANARIES = [
  'ya29.a0AfB_examplegoogleaccesstoken1234567890',
  '1//0abcXYZexamplegooglerefreshtoken1234567',
  'xoxb-1234567890-ABCDEFghijkl',
  // Slack's rotating access and refresh tokens. Assembled here so that no
  // token-shaped literal sits in the source for secret scanners to flag.
  ['xoxe', 'xoxp-1-' + 'a'.repeat(40)].join('.'),
  ['xoxe', '1-' + 'b'.repeat(40)].join('-'),
  'ghp_abcdefghijklmnopqrstuvwx0123456789',
  'Bearer abcdefghijklmnop0123456789ABCDEF',
];

describe('redaction / canary harness', () => {
  it('detects every canary token shape', () => {
    for (const c of CANARIES) {
      expect(scanForSecrets(c).length).toBeGreaterThan(0);
    }
  });

  it('masks a whole colon-separated token after Bearer, not only its first part', () => {
    const token = '3c1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f:Ab3dEf7hIj1lMn5p:Qr9tUv3xYz7bCd1fGh5jKl9n';
    const red = redactSecrets(`Authorization: Bearer ${token}`);
    expect(red).toBe('Authorization: [REDACTED]');
  });

  it('redacts secrets out of a log line', () => {
    const line = `refresh failed for account with token ${CANARIES[0]} at 12:00`;
    const red = redactSecrets(line);
    expect(red).toContain('[REDACTED]');
    expect(red).not.toContain('ya29.');
  });

  it('redacts the password in a database address and keeps the rest readable', () => {
    const line = 'connect failed: postgres://roster_app:s3cr3t-Pa55word@db.internal:5432/roster';
    const red = redactSecrets(line);
    expect(red).not.toContain('s3cr3t-Pa55word');
    expect(red).toContain('postgres://roster_app:');
    expect(red).toContain('@db.internal:5432/roster');
  });

  it('does not mistake a port for a password', () => {
    for (const url of [
      'http://127.0.0.1:8080/connect/linear/callback',
      'https://roster.example.com:8443',
      'postgres://db.internal:5432/roster?user=a@b',
    ]) {
      expect(redactSecrets(url)).toBe(url);
    }
  });

  it('assertNoSecrets throws on a leak and passes on clean text', () => {
    expect(() => assertNoSecrets(`token=${CANARIES[2]}`)).toThrow(/leak/i);
    expect(() => assertNoSecrets('tool=gmail_search account=acme outcome=ok')).not.toThrow();
  });

  it('masks a JWT wherever it stands on its own', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJlX2hlcmVfMTIz';
    for (const line of [jwt, `token ${jwt} end`, `access_token=${jwt}`, `"${jwt}"`, `/${jwt}`]) {
      expect(redactSecrets(line)).not.toContain('eyJzdWIi');
    }
  });

  it('stays fast on text built to make the JWT pattern backtrack', () => {
    // Before the fix this took about 1.7 seconds and blocked the process.
    const crafted = `foo://${'eyJ-'.repeat(22_500)}/cb`;
    const started = performance.now();
    redactSecrets(crafted);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it('masks emails for logs', () => {
    expect(maskEmail('ada@example.com')).toBe('a***@e***');
  });
});

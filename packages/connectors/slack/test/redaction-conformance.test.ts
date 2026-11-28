/**
 * Slack token redaction.
 *
 * The point of this suite is a GAP: redaction's built-in `slack` pattern
 * (`xox[baprs]-…`) predates token rotation. On a rotating access token
 * (`xoxe.xoxp-…`) it matches only the tail after the dot; on a refresh token
 * (`xoxe-…`) it matches nothing at all. The first test below proves that gap
 * is real with the connector's patterns absent — so if the built-ins ever
 * learn these shapes, that test fails and this file shrinks.
 *
 * Canary provenance: the structure was checked by character class against
 * real credentials (an access token of 180 chars and its refresh token, both
 * matched in full; never logged). Every character below is invented.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  redactSecrets,
  scanForSecrets,
  registerSecretPattern,
  registeredPatternNames,
  resetSecretPatterns,
} from '@roster/redaction';
import { slackConnector } from '../src/index';

const ACCESS =
  'xoxe.xoxp-1-Mi0xLTAxMjM0NTY3ODkwMTItMTIzNDU2Nzg5MDEyMy1BYkNkRWZHaElq' +
  'LXNvbWUtaW52ZW50ZWQtdGFpbC1jaGFyYWN0ZXJzLTAxMjM0NTY3ODlBQkNERUY';
const REFRESH = 'xoxe-1-QW4taW52ZW50ZWQtcmVmcmVzaC10b2tlbi10YWlsLTAxMjM0NTY3ODk';

describe('slack redaction conformance', () => {
  it('the built-ins alone MISS rotation-era tokens — the gap this connector closes', () => {
    resetSecretPatterns();
    // Refresh token: completely invisible to the built-ins.
    expect(redactSecrets(`refresh failed: ${REFRESH} rejected`)).toContain(REFRESH);
    // Access token: the xoxp tail gets caught, but the xoxe. prefix leaks —
    // a partial redaction that still identifies the token family and length.
    const partly = redactSecrets(ACCESS);
    expect(partly).not.toBe(ACCESS);
    expect(partly).toContain('xoxe.');
  });

  describe('with the connector registered', () => {
    beforeAll(() => {
      resetSecretPatterns();
      for (const p of slackConnector.secretPatterns ?? []) registerSecretPattern(p);
    });
    afterAll(() => resetSecretPatterns());

    it('declares both rotation shapes, each with the g flag', () => {
      const patterns = slackConnector.secretPatterns ?? [];
      expect(patterns).toHaveLength(2);
      for (const p of patterns) expect(p.re.global, `pattern "${p.name}"`).toBe(true);
    });

    it('registers under NEW names — the built-in stays for classic tokens', () => {
      // Unlike Gmail (which re-declares the built-ins' own names so
      // registration dedupes), these are genuinely new shapes. The built-in
      // `slack` matcher must survive alongside them: classic non-rotating
      // xoxp/xoxb tokens still exist in the wild.
      const names = registeredPatternNames();
      expect(names).toContain('slack');
      for (const p of slackConnector.secretPatterns ?? []) {
        expect(
          names.filter((n) => n === p.name),
          `duplicate matcher for ${p.name}`,
        ).toHaveLength(1);
      }
    });

    it('redacts both shapes out of an error line, leaving no fragment', () => {
      for (const canary of [ACCESS, REFRESH]) {
        const line = `upstream 401 for alias "work": {"error":"invalid_auth ${canary}"}`;
        const red = redactSecrets(line);
        expect(red, `not fully redacted: ${canary.slice(0, 10)}…`).not.toContain(canary);
        // No partial leak either: the tail is the secret part, and the built-in
        // matching before us can leave a bare `xoxe.` prefix — which is fine —
        // but never any run of actual token characters.
        expect(red).not.toContain(canary.slice(-24));
        expect(red).not.toContain(canary.slice(12, 36));
        expect(red).toContain('[REDACTED]');
      }
    });

    it('matches the WHOLE access token, not only the tail the built-in sees', () => {
      // The built-in `slack` pattern also fires on the xoxp- tail, so two
      // overlapping hits are expected. The guarantee that matters: one of them
      // is the complete token, from `xoxe.` to the last character.
      const values = scanForSecrets(ACCESS).map((h) => h.value);
      expect(values).toContain(ACCESS);
    });

    it('matches the whole refresh token', () => {
      const hits = scanForSecrets(REFRESH);
      expect(hits.map((h) => h.value)).toContain(REFRESH);
    });

    it('catches a token mid-line, not only at the start', () => {
      expect(redactSecrets(`refresh spent: ${REFRESH}, rotating`)).not.toContain(REFRESH);
    });

    it('leaves ordinary Slack identifiers alone', () => {
      // Over-redaction removes exactly the ids needed to read a log. Channel
      // ids, user ids, message timestamps and the upstream URL all survive.
      for (const line of [
        'connected slack alias "work" as U0AAAAAAAAA in C0BBBBBBBBB',
        'POST https://mcp.slack.com/mcp -> 200 in 84ms',
        'thread 1234567890.123456 has 3 replies',
        'scheduled nothing: slack_schedule_message is not exposed',
      ]) {
        expect(redactSecrets(line)).toBe(line);
      }
    });

    it('does not fire on a short xoxe- fragment in prose', () => {
      // The {20,} floor keeps the refresh pattern off ordinary text that
      // happens to mention the prefix, e.g. documentation.
      const line = 'rotation tokens start with xoxe-1 followed by a long tail';
      expect(redactSecrets(line)).toBe(line);
    });

    it('scans correctly when a caller has dirtied a shared pattern object', () => {
      // matchAll honours lastIndex, so a g-flag RegExp someone called .test()
      // on would silently miss a token at offset 0.
      const pattern = slackConnector.secretPatterns?.[0];
      pattern?.re.test(`${ACCESS} ${ACCESS}`);
      expect(scanForSecrets(ACCESS).map((h) => h.value)).toContain(ACCESS);
    });
  });
});

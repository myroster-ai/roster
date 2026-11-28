/**
 * Granted-scope parsing across provider dialects.
 *
 * The first production Slack connect failed with every declared scope reported
 * missing, after a consent screen the user had accepted in full. Slack returns
 * scopes comma-delimited where RFC 6749 says space-delimited; the old parser
 * split on a space and saw one 300-character scope. These pin both dialects.
 */

import { describe, expect, it } from 'vitest';
import { parseScopeList } from '../src/flow';

describe('parseScopeList', () => {
  it('splits the RFC 6749 space-delimited form', () => {
    expect(parseScopeList('read write offline_access')).toEqual([
      'read',
      'write',
      'offline_access',
    ]);
  });

  it("splits Slack's comma-delimited form", () => {
    expect(parseScopeList('channels:history,groups:history,search:read.public,chat:write')).toEqual(
      ['channels:history', 'groups:history', 'search:read.public', 'chat:write'],
    );
  });

  it('tolerates a provider that mixes both, and stray whitespace', () => {
    expect(parseScopeList(' read, write  offline_access ,')).toEqual([
      'read',
      'write',
      'offline_access',
    ]);
  });

  it('keeps URL-shaped scopes intact', () => {
    // Google's scopes are URLs; neither the colon nor the slashes may split.
    expect(
      parseScopeList(
        'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose openid',
      ),
    ).toEqual([
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.compose',
      'openid',
    ]);
  });

  it('returns nothing for an absent, empty, or non-string scope', () => {
    for (const raw of [undefined, null, '', 42, [] as unknown]) {
      expect(parseScopeList(raw)).toEqual([]);
    }
  });
});

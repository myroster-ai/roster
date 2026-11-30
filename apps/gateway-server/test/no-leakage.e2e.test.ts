/**
 * The multi-account no-leakage regression.
 *
 * Proves the property that makes Roster safe: across many interleaved calls,
 * every request is executed with EXACTLY the token of the (owner, alias) it
 * named — two accounts of one user never cross, two users sharing an alias name
 * never cross — and no token ever appears in what the model receives.
 *
 * This test is meant to live in CI permanently.
 */

import { describe, it, expect } from 'vitest';
import { FakeUpstream } from '@roster/testkit';
import { scanForSecrets } from '@roster/redaction';
import { makeHarness, connectClient, callText } from './harness';

// Bearer-shaped so that, if any leaked, the canary scan would catch it.
const TOKENS = {
  'owner_1:business': 'lin_live_business_AAAAAAAAAAAAAAAA',
  'owner_1:personal': 'lin_live_personal_BBBBBBBBBBBBBBBB',
  'owner_2:business': 'lin_live_other_CCCCCCCCCCCCCCCCCC',
} as const;

describe('multi-account no-leakage regression', () => {
  it('routes each interleaved call to the correct token for one owner with two accounts', async () => {
    const h = makeHarness();
    await h.connect.connect({
      ownerId: 'owner_1',
      provider: 'linear',
      alias: 'business',
      token: acct('lin-biz', TOKENS['owner_1:business']),
    });
    await h.connect.connect({
      ownerId: 'owner_1',
      provider: 'linear',
      alias: 'personal',
      token: acct('lin-per', TOKENS['owner_1:personal']),
    });

    const label = new Map<string, string>([
      [TOKENS['owner_1:business'], 'business'],
      [TOKENS['owner_1:personal'], 'personal'],
    ]);
    const upstream = new FakeUpstream({ identify: (t) => label.get(t) });
    const client = await connectClient('owner_1', h.accounts, h.registry, upstream);

    const sequence = ['business', 'personal', 'business', 'business', 'personal', 'personal'];
    const transcript: string[] = [];
    for (const [i, alias] of sequence.entries()) {
      const res = await callText(client, 'linear_list_issues', { account: alias, marker: i });
      expect(res.isError).toBe(false);
      transcript.push(res.text);
      // the upstream acted as exactly the requested alias
      expect(JSON.parse(res.text).actedAs).toBe(alias);
    }

    // every forwarded token matched the alias named on that call
    expect(upstream.calls.map((c) => c.accessToken)).toEqual(
      sequence.map((a) => TOKENS[`owner_1:${a}` as keyof typeof TOKENS]),
    );
    // and nothing token-shaped ever reached the model
    for (const text of transcript) expect(scanForSecrets(text)).toEqual([]);
  });

  it('keeps two owners who share the alias name "business" completely separate', async () => {
    const h = makeHarness();
    await h.connect.connect({
      ownerId: 'owner_1',
      provider: 'linear',
      alias: 'business',
      token: acct('lin-1', TOKENS['owner_1:business']),
    });
    await h.connect.connect({
      ownerId: 'owner_2',
      provider: 'linear',
      alias: 'business',
      token: acct('lin-2', TOKENS['owner_2:business']),
    });

    // one shared upstream (as a real broker would be), two owner-bound clients
    const upstream = new FakeUpstream();
    const c1 = await connectClient('owner_1', h.accounts, h.registry, upstream);
    const c2 = await connectClient('owner_2', h.accounts, h.registry, upstream);

    await callText(c1, 'linear_list_issues', { account: 'business' });
    await callText(c2, 'linear_list_issues', { account: 'business' });
    await callText(c1, 'linear_list_issues', { account: 'business' });

    expect(upstream.calls.map((c) => c.accessToken)).toEqual([
      TOKENS['owner_1:business'],
      TOKENS['owner_2:business'],
      TOKENS['owner_1:business'],
    ]);
  });

  it('scopes roster_list_accounts to the calling owner only', async () => {
    const h = makeHarness();
    await h.connect.connect({
      ownerId: 'owner_1',
      provider: 'linear',
      alias: 'business',
      token: acct('lin-1', TOKENS['owner_1:business']),
    });
    await h.connect.connect({
      ownerId: 'owner_1',
      provider: 'linear',
      alias: 'personal',
      token: acct('lin-1b', TOKENS['owner_1:personal']),
    });
    await h.connect.connect({
      ownerId: 'owner_2',
      provider: 'linear',
      alias: 'business',
      token: acct('lin-2', TOKENS['owner_2:business']),
    });

    const c1 = await connectClient('owner_1', h.accounts, h.registry, new FakeUpstream());
    const res = await callText(c1, 'roster_list_accounts', {});
    const list = JSON.parse(res.text) as Array<{ alias: string }>;
    expect(list.map((a) => a.alias).sort()).toEqual(['business', 'personal']);

    // owner_1's listing contains no token material at all
    expect(scanForSecrets(res.text)).toEqual([]);
    for (const t of Object.values(TOKENS)) expect(res.text).not.toContain(t);
  });
});

function acct(providerAccountId: string, accessToken: string) {
  return {
    providerAccountId,
    accountEmail: null,
    scopes: ['read'],
    refreshToken: null,
    accessExpiresAt: null,
    accessToken,
  };
}

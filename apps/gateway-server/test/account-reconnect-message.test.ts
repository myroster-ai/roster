/**
 * What the assistant reads when one account needs connecting again.
 *
 * A token that can no longer be renewed fails that one account, not the
 * session: other accounts keep working. The answer is the only thing the
 * assistant has to go on mid-task, so it has to say how to recover: connect
 * the account again under the same name, and hand the person the link.
 */

import { describe, expect, it } from 'vitest';
import { ConnectorRegistry, defineConnector, type UpstreamCaller } from '@roster/connector-sdk';
import { AccountService, ConnectService } from '@roster/accounts';
import { LocalKeyWrapper } from '@roster/vault';
import { FixedClock } from '@roster/core-domain';
import { InMemoryAccountDirectory } from '@roster/testkit';
import { AccountUnavailableError } from '@roster/accounts';
import { ConnectorRouter, forAssistant, forPerson } from '../src/connector-router';
import type { ApprovalOutcome, WriteConfirmer } from '../src/write-gate';

const OWNER = '33333333-3333-4333-8333-333333333333';

const connector = defineConnector({
  id: 'fake',
  displayName: 'Fake',
  upstream: { kind: 'http', url: 'https://mcp.fake.test/mcp' },
  tokenLongevity: 'non_expiring',
  secretPatterns: [{ name: 'fake-test', re: /\bfake_[A-Za-z0-9]{8,}/g }],
  tools: [
    { name: 'fake_list', description: 'read', inputSchema: { type: 'object' }, mutates: false },
    {
      name: 'fake_create',
      description: 'write',
      mutates: true,
      destructive: false,
      inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
    },
  ],
});

async function harness() {
  const dir = new InMemoryAccountDirectory();
  const wrapper = new LocalKeyWrapper(Buffer.alloc(32, 9).toString('base64'));
  const connect = new ConnectService({ directory: dir, wrapper });
  for (const alias of ['work', 'personal']) {
    await connect.connect({
      ownerId: OWNER,
      provider: 'fake',
      alias,
      token: {
        providerAccountId: `acct-${alias}`,
        accountEmail: `${alias}@example.test`,
        scopes: [],
        accessToken: `fake_${alias}token123`,
        // Only an account with a refresh token can fail to renew.
        refreshToken: `fake_${alias}refresh123`,
        accessExpiresAt: null,
      },
    });
  }
  const calls: string[] = [];
  const upstream: UpstreamCaller = {
    call: async (r) => {
      calls.push(r.accessToken);
      return { content: [{ type: 'text', text: '{"ok":true}' }], isError: false };
    },
  };
  const registry = new ConnectorRegistry();
  registry.register(connector);
  const accounts = new AccountService({ directory: dir, wrapper, clock: new FixedClock(1_000) });
  const router = new ConnectorRouter(registry, accounts, upstream);
  /** What the refresher does when the provider says the grant is dead. */
  const markNeedsReauth = async (alias: string) => {
    const row = await dir.findByAlias({ ownerId: OWNER, provider: 'fake', alias });
    const store = dir.asRefreshStore();
    expect(await store.claimOne(row!.id, 1_000, 60_000)).not.toBeNull();
    await store.markStatus(row!.id, 'needs_reauth');
  };
  return { router, calls, markNeedsReauth };
}

describe('an account that needs connecting again', () => {
  it('tells the assistant how to reconnect it, and reaches nothing upstream', async () => {
    const h = await harness();
    await h.markNeedsReauth('work');

    const res = await h.router.call('fake_list', { account: 'work' }, { ownerId: OWNER });

    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toBe(
      'Account "work" (fake) needs connecting again: the provider no longer accepts its sign-in. ' +
        'To fix it, call roster_connect_account with provider "fake" and alias "work", and ' +
        'give the user the link it returns. Once they approve, "work" works again under the ' +
        'same name; it must be the same fake account as before.',
    );
    expect(h.calls).toEqual([]);
  });

  it('leaves the other accounts working in the same session', async () => {
    const h = await harness();
    await h.markNeedsReauth('work');

    await h.router.call('fake_list', { account: 'work' }, { ownerId: OWNER });
    const other = await h.router.call('fake_list', { account: 'personal' }, { ownerId: OWNER });

    expect(other.isError).toBe(false);
    expect(h.calls).toEqual(['fake_personaltoken123']);
  });

  it('tells the person on an approval page what to ask for, not which tool to call', async () => {
    // A change waits for approval on a page; meanwhile the account stops working.
    const h = await harness();
    let pending: (() => Promise<ApprovalOutcome>) | undefined;
    const toPage: WriteConfirmer = {
      confirm: async (req) => {
        pending = req.perform;
        return { approved: false, reason: 'Waiting for approval on a page.' };
      },
    };
    await h.router.call(
      'fake_create',
      { account: 'work', title: 'x' },
      { ownerId: OWNER, confirmWrite: toPage },
    );
    await h.markNeedsReauth('work');

    const outcome = await pending!();

    expect(outcome).toEqual({
      ok: false,
      detail:
        'Account "work" (fake) needs connecting again: the provider no longer accepts its ' +
        'sign-in. This change was not made. Ask your assistant to connect "work" again, then ' +
        'to make the change again.',
    });
    expect(h.calls).toEqual([]);
  });
});

describe('a renewal that did not go through', () => {
  // It may pass on its own, so both readers are told to try again first.
  const err = new AccountUnavailableError('gmail', 'personal', 'refresh_failed');

  it('tells the assistant to retry, then how to reconnect if it keeps failing', () => {
    expect(forAssistant(err)).toBe(
      'Account "personal" (gmail) could not be renewed just now. Try again in a minute. If ' +
        'it keeps failing, call roster_connect_account with provider "gmail" and alias ' +
        '"personal", and give the user the link it returns. Once they approve, "personal" ' +
        'works again under the same name; it must be the same gmail account as before.',
    );
  });

  it('tells the person to have it tried again', () => {
    expect(forPerson(err)).toBe(
      'Account "personal" (gmail) could not be renewed just now. This change was not made. ' +
        'Ask your assistant to try it again in a minute.',
    );
  });
});

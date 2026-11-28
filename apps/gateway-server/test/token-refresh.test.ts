/**
 * On-demand token refresh, end to end.
 *
 * The bug this covers was not a wrong line of code — it was a path that had
 * never been walked. Linear's connector declared `non_expiring`, so nothing
 * refreshed; `onDemandRefresh` was documented as required and left unwired; and
 * the refresher had no store outside the testkit. Every unit test passed while a
 * real account died 24 hours after it was connected.
 *
 * So these tests deliberately assert on the OUTCOME a user experiences — "does
 * resolving an alias hand back a token that works" — rather than on the internal
 * calls that were individually fine all along.
 *
 * The directory and the refresh store here are ONE object
 * (`asRefreshStore()`), because in Postgres they are one table. Two independent
 * doubles would let a refresh succeed against rows the resolver cannot see.
 */

import { describe, it, expect } from 'vitest';
import { AccountService, ConnectService } from '@roster/accounts';
import { LocalKeyWrapper, encryptToken } from '@roster/vault';
import {
  AmbiguousRefreshError,
  FixedClock,
  type ProviderClient,
  type RefreshResult,
} from '@roster/core-domain';
import { InMemoryAccountDirectory } from '@roster/testkit';
import type { DiscoveredProvider, FetchLike, RegisteredClient } from '@roster/oauth';
import { OAuthProviderClient, OnDemandRefresher } from '../src/token-refresh';

const OWNER = '11111111-1111-4111-8111-111111111111';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const MARGIN = 10 * MIN;

/** A provider whose every refresh is observable and, optionally, blockable. */
class SpyProvider implements ProviderClient {
  calls = 0;
  private release?: () => void;
  readonly blocked: Promise<void>;
  private gate = Promise.resolve();

  constructor(
    private readonly clock: FixedClock,
    private readonly ttlMs = HOUR,
  ) {
    this.blocked = Promise.resolve();
  }

  /** Make the next refresh hang until `open()` is called. */
  block(): void {
    this.gate = new Promise<void>((resolve) => {
      this.release = resolve;
    });
  }

  open(): void {
    this.release?.();
  }

  async refresh(refreshToken: string): Promise<RefreshResult> {
    this.calls += 1;
    await this.gate;
    return {
      accessToken: `fresh-access-${this.calls}`,
      accessExpiresAt: this.clock.now() + this.ttlMs,
      refreshToken: `rotated-${refreshToken}-${this.calls}`,
    };
  }
}

interface Harness {
  clock: FixedClock;
  directory: InMemoryAccountDirectory;
  accounts: AccountService;
  provider: SpyProvider;
}

async function harness(
  opts: { provider?: ProviderClient; accessTtlMs?: number } = {},
): Promise<Harness> {
  const clock = new FixedClock(0);
  const wrapper = new LocalKeyWrapper(Buffer.alloc(32, 7).toString('base64'));
  const directory = new InMemoryAccountDirectory();
  const spy = new SpyProvider(clock);
  const provider = opts.provider ?? spy;

  await new ConnectService({ directory, wrapper, safetyMarginMs: MARGIN }).connect({
    ownerId: OWNER,
    provider: 'linear',
    alias: 'work',
    token: {
      providerAccountId: 'lin-1',
      accountEmail: 'work@example.com',
      scopes: ['read', 'write'],
      accessToken: 'original-access',
      refreshToken: 'original-refresh',
      accessExpiresAt: clock.now() + (opts.accessTtlMs ?? 24 * HOUR),
    },
  });

  const refresher = new OnDemandRefresher({
    store: directory.asRefreshStore(),
    directory,
    providers: new Map<string, ProviderClient>([['linear', provider]]),
    wrapper,
    clock,
    safetyMarginMs: MARGIN,
    pollMs: 1,
    waitMs: 5 * MIN,
    // Time only moves when something waits, so a follower's deadline is always
    // reachable and no test depends on real elapsed time.
    sleep: async (ms) => {
      clock.advance(ms);
      await Promise.resolve();
    },
  });

  const accounts = new AccountService({
    directory,
    wrapper,
    clock,
    safetyMarginMs: 30_000,
    onDemandRefresh: refresher.run,
  });

  return { clock, directory, accounts, provider: spy };
}

const key = { ownerId: OWNER, provider: 'linear', alias: 'work' };

describe('a 24-hour token, one day later', () => {
  it('resolves to a NEWLY refreshed access token instead of failing', async () => {
    const h = await harness();

    // Before expiry nothing should happen — a refresh that fires early is its
    // own bug (churning a rotating provider's tokens for no reason).
    expect((await h.accounts.getAccessToken(key)).accessToken).toBe('original-access');
    expect(h.provider.calls).toBe(0);

    // This is the exact moment `oauthtest` died in production.
    h.clock.set(24 * HOUR);

    const resolved = await h.accounts.getAccessToken(key);
    expect(resolved.accessToken).toBe('fresh-access-1');
    expect(h.provider.calls).toBe(1);
  });

  it('persists the refreshed token, so the next call needs no second refresh', async () => {
    const h = await harness();
    h.clock.set(24 * HOUR);

    await h.accounts.getAccessToken(key);
    const second = await h.accounts.getAccessToken(key);

    expect(second.accessToken).toBe('fresh-access-1');
    expect(h.provider.calls).toBe(1);
  });

  it('stores the rotated refresh token, so the next refresh is not replaying a spent one', async () => {
    const h = await harness();
    h.clock.set(24 * HOUR);
    await h.accounts.getAccessToken(key);

    const row = await h.directory.findByAlias(key);
    // Rotated once, from the value connect stored.
    expect(row?.encRefreshToken).not.toBeNull();
    expect(row?.tokenVersion).toBe(2);
  });

  it('sets a refresh due time at connect, so the scheduler can see the account at all', async () => {
    const h = await harness();
    const row = await h.directory.findByAlias(key);
    // The NULL that made every connected account invisible to the refresher.
    expect(row?.nextRefreshDueAt).toBe(24 * HOUR - MARGIN);
  });
});

describe('single-flight', () => {
  it('refreshes exactly once when two callers race for the same account', async () => {
    const h = await harness();
    h.clock.set(24 * HOUR);
    h.provider.block();

    const first = h.accounts.getAccessToken(key);
    // Let the leader claim the lease and reach the provider before the second
    // caller arrives — otherwise the race never actually happens.
    await Promise.resolve();
    const second = h.accounts.getAccessToken(key);

    h.provider.open();
    const [a, b] = await Promise.all([first, second]);

    // One exchange, two callers served. Two would have spent the same rotating
    // refresh token twice and bricked the account.
    expect(h.provider.calls).toBe(1);
    expect(a.accessToken).toBe('fresh-access-1');
    expect(b.accessToken).toBe('fresh-access-1');
  });

  it('serves five concurrent callers from one refresh', async () => {
    const h = await harness();
    h.clock.set(24 * HOUR);
    h.provider.block();

    const first = h.accounts.getAccessToken(key);
    await Promise.resolve();
    const rest = [0, 1, 2, 3].map(() => h.accounts.getAccessToken(key));

    h.provider.open();
    const all = await Promise.all([first, ...rest]);

    expect(h.provider.calls).toBe(1);
    expect(all.every((r) => r.accessToken === 'fresh-access-1')).toBe(true);
  });
});

describe('when a refresh cannot succeed', () => {
  class TerminalProvider implements ProviderClient {
    async refresh(): Promise<RefreshResult> {
      throw new Error('invalid_grant: refresh token revoked');
    }
  }

  class TimingOutProvider implements ProviderClient {
    async refresh(): Promise<RefreshResult> {
      throw new AmbiguousRefreshError('timed out');
    }
  }

  it('lands the account in needs_reauth rather than leaving it "active" and unusable', async () => {
    const h = await harness({ provider: new TerminalProvider() });
    h.clock.set(24 * HOUR);

    await expect(h.accounts.getAccessToken(key)).rejects.toThrow();

    // The precise failure from production: `oauthtest` sat at `active` while
    // being dead, so nothing — not the user, not roster_list_accounts — could
    // tell that reconnecting was the fix.
    const [summary] = await h.accounts.listAccounts(OWNER);
    expect(summary?.status).toBe('needs_reauth');
  });

  it('routes an ambiguous timeout to verify_needed, never to needs_reauth', async () => {
    const h = await harness({ provider: new TimingOutProvider() });
    h.clock.set(24 * HOUR);

    await expect(h.accounts.getAccessToken(key)).rejects.toThrow();

    // The token MAY have rotated server-side. Flagging needs_reauth would throw
    // away a credential that still works.
    const [summary] = await h.accounts.listAccounts(OWNER);
    expect(summary?.status).toBe('verify_needed');
  });
});

describe('OAuthProviderClient', () => {
  const ORIGIN = 'https://mcp.fake.test';

  const discovered: DiscoveredProvider = {
    resource: `${ORIGIN}/mcp`,
    metadata: {
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/authorize`,
      // Deliberately NOT the provider's documented public token URL. Roster's
      // tokens are issued by the MCP server's own authorization server, and
      // this is the distinction that made the first revocation attempt fail.
      token_endpoint: `${ORIGIN}/token`,
    },
    scopesSupported: ['read', 'write'],
  };
  const client: RegisteredClient = {
    clientId: 'client-abc',
    redirectUri: `${ORIGIN}/connect/fake/callback`,
  };

  function captureFetch(body: unknown, status = 200) {
    const seen: { url: string; params: URLSearchParams }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      seen.push({
        url: String(url),
        params: new URLSearchParams(String(init?.body ?? '')),
      });
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    return { seen, fetchImpl };
  }

  it('posts a refresh_token grant to the DISCOVERED token endpoint', async () => {
    const { seen, fetchImpl } = captureFetch({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      expires_in: 86399,
      token_type: 'Bearer',
    });
    const clock = new FixedClock(1_000);

    const result = await new OAuthProviderClient('fake', {
      targetFor: async () => ({ provider: discovered, client }),
      clock,
      fetchImpl,
    }).refresh('old-refresh');

    expect(seen[0]?.url).toBe(`${ORIGIN}/token`);
    expect(seen[0]?.params.get('grant_type')).toBe('refresh_token');
    expect(seen[0]?.params.get('refresh_token')).toBe('old-refresh');
    expect(seen[0]?.params.get('client_id')).toBe('client-abc');

    expect(result.accessToken).toBe('new-access');
    expect(result.refreshToken).toBe('new-refresh');
    // Linear's real value: 86399 seconds from now.
    expect(result.accessExpiresAt).toBe(1_000 + 86_399_000);
  });

  it('assumes a SHORT lifetime when the provider omits expires_in', async () => {
    const { fetchImpl } = captureFetch({ access_token: 'new-access', token_type: 'Bearer' });
    const clock = new FixedClock(0);

    const result = await new OAuthProviderClient('fake', {
      targetFor: async () => ({ provider: discovered, client }),
      clock,
      fetchImpl,
    }).refresh('old-refresh');

    // Re-checking sooner than necessary costs one exchange. Assuming the token
    // lives forever is the mistake that produced this whole ticket.
    expect(result.accessExpiresAt).toBe(HOUR);
  });

  it('reports a missing client registration as terminal, not as something to retry', async () => {
    const clock = new FixedClock(0);
    const client = new OAuthProviderClient('fake', {
      targetFor: async () => null,
      clock,
      fetchImpl: async () => new Response('{}'),
    });
    // "invalid_client" is what classifyOAuthError reads to route this to
    // needs_reauth; a retry loop would never find a registration that is absent.
    await expect(client.refresh('rt')).rejects.toThrow(/invalid_client/);
  });

  it('surfaces the provider error code so the classifier can see it', async () => {
    const { fetchImpl } = captureFetch({ error: 'invalid_grant' }, 400);
    const clock = new FixedClock(0);

    await expect(
      new OAuthProviderClient('fake', {
        targetFor: async () => ({ provider: discovered, client }),
        clock,
        fetchImpl,
      }).refresh('spent-token'),
    ).rejects.toThrow(/invalid_grant/);
  });
});

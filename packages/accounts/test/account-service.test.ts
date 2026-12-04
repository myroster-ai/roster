import { describe, it, expect, beforeEach } from 'vitest';
import { FixedClock, type StoredAccount } from '@roster/core-domain';
import { LocalKeyWrapper, encryptToken, tokenBinding } from '@roster/vault';
import { InMemoryAccountDirectory } from '@roster/testkit';
import {
  AccountService,
  ConnectService,
  AccountNotFoundError,
  AccountUnavailableError,
  type OAuthTokenResult,
} from '../src/index';

const MASTER = Buffer.alloc(32, 1).toString('base64');
const OWNER_A = 'owner_a';
const OWNER_B = 'owner_b';

function token(partial: Partial<OAuthTokenResult> & { accessToken: string }): OAuthTokenResult {
  return {
    providerAccountId: 'acct-default',
    accountEmail: null,
    scopes: [],
    refreshToken: null,
    accessExpiresAt: null,
    ...partial,
  };
}

describe('AccountService', () => {
  let dir: InMemoryAccountDirectory;
  let wrapper: LocalKeyWrapper;
  let clock: FixedClock;
  let connect: ConnectService;

  beforeEach(() => {
    dir = new InMemoryAccountDirectory();
    wrapper = new LocalKeyWrapper(MASTER);
    clock = new FixedClock(1_000_000);
    connect = new ConnectService({ directory: dir, wrapper });
  });

  const svc = (extra?: {
    onDemandRefresh?: (a: StoredAccount) => Promise<void>;
    safetyMarginMs?: number;
  }) => new AccountService({ directory: dir, wrapper, clock, ...extra });

  it('resolves a fresh access token for an owner-scoped alias', async () => {
    await connect.connect({
      ownerId: OWNER_A,
      provider: 'linear',
      alias: 'business',
      token: token({ accessToken: 'linear-business-secret', providerAccountId: 'lin-1' }),
    });
    const resolved = await svc().getAccessToken({
      ownerId: OWNER_A,
      provider: 'linear',
      alias: 'business',
    });
    expect(resolved.accessToken).toBe('linear-business-secret');
    expect(resolved.providerAccountId).toBe('lin-1');
  });

  it("isolates tenants: owner B cannot resolve owner A's alias", async () => {
    await connect.connect({
      ownerId: OWNER_A,
      provider: 'linear',
      alias: 'business',
      token: token({ accessToken: 'a-secret', providerAccountId: 'lin-a' }),
    });
    await expect(
      svc().getAccessToken({ ownerId: OWNER_B, provider: 'linear', alias: 'business' }),
    ).rejects.toBeInstanceOf(AccountNotFoundError);
  });

  it('gives each owner their OWN token for the same alias name', async () => {
    await connect.connect({
      ownerId: OWNER_A,
      provider: 'linear',
      alias: 'business',
      token: token({ accessToken: 'token-A', providerAccountId: 'lin-a' }),
    });
    await connect.connect({
      ownerId: OWNER_B,
      provider: 'linear',
      alias: 'business',
      token: token({ accessToken: 'token-B', providerAccountId: 'lin-b' }),
    });
    const a = await svc().getAccessToken({
      ownerId: OWNER_A,
      provider: 'linear',
      alias: 'business',
    });
    const b = await svc().getAccessToken({
      ownerId: OWNER_B,
      provider: 'linear',
      alias: 'business',
    });
    expect(a.accessToken).toBe('token-A');
    expect(b.accessToken).toBe('token-B');
  });

  it('throws AccountNotFound for an unknown alias', async () => {
    await expect(
      svc().getAccessToken({ ownerId: OWNER_A, provider: 'linear', alias: 'nope' }),
    ).rejects.toBeInstanceOf(AccountNotFoundError);
  });

  it('treats alias as case-sensitive (distinct accounts)', async () => {
    await connect.connect({
      ownerId: OWNER_A,
      provider: 'linear',
      alias: 'Business',
      token: token({ accessToken: 'upper', providerAccountId: 'lin-u' }),
    });
    await expect(
      svc().getAccessToken({ ownerId: OWNER_A, provider: 'linear', alias: 'business' }),
    ).rejects.toBeInstanceOf(AccountNotFoundError);
  });

  it('refuses a token when the account status is terminal', async () => {
    const acct = await connect.connect({
      ownerId: OWNER_A,
      provider: 'linear',
      alias: 'dead',
      token: token({ accessToken: 'x', providerAccountId: 'lin-d' }),
    });
    await dir.updateTokens(
      { id: acct.id, ownerId: OWNER_A },
      {
        encAccessToken: acct.encAccessToken,
        encRefreshToken: acct.encRefreshToken,
        accessExpiresAt: null,
        nextRefreshDueAt: null,
        kmsKeyVersion: wrapper.keyVersion,
        scopes: [],
        status: 'needs_reauth',
      },
    );
    await expect(
      svc().getAccessToken({ ownerId: OWNER_A, provider: 'linear', alias: 'dead' }),
    ).rejects.toBeInstanceOf(AccountUnavailableError);
  });

  it('never treats a non-expiring token as stale, even far in the future', async () => {
    await connect.connect({
      ownerId: OWNER_A,
      provider: 'linear',
      alias: 'forever',
      token: token({ accessToken: 'eternal', accessExpiresAt: null, providerAccountId: 'lin-f' }),
    });
    clock.advance(400 * 24 * 60 * 60 * 1000); // > a year
    const r = await svc().getAccessToken({
      ownerId: OWNER_A,
      provider: 'linear',
      alias: 'forever',
    });
    expect(r.accessToken).toBe('eternal');
  });

  it('with no refresher, an expired access token is unavailable (not silently used)', async () => {
    await connect.connect({
      ownerId: OWNER_A,
      provider: 'google',
      alias: 'mail',
      token: token({
        accessToken: 'stale',
        accessExpiresAt: clock.now() + 1000,
        providerAccountId: 'g-1',
      }),
    });
    clock.advance(2000); // now past expiry
    await expect(
      svc({ safetyMarginMs: 0 }).getAccessToken({
        ownerId: OWNER_A,
        provider: 'google',
        alias: 'mail',
      }),
    ).rejects.toMatchObject({ code: 'account_unavailable', status: 'token_expired' });
  });

  it('refreshes on demand when the access token is stale, then returns the fresh one', async () => {
    const acct = await connect.connect({
      ownerId: OWNER_A,
      provider: 'google',
      alias: 'mail',
      token: token({
        accessToken: 'old',
        accessExpiresAt: clock.now() + 1000,
        providerAccountId: 'g-1',
      }),
    });
    clock.advance(2000);
    const onDemandRefresh = async (a: StoredAccount) => {
      const enc = JSON.stringify(
        await encryptToken(wrapper, 'fresh-after-refresh', tokenBinding(a, 'access')),
      );
      await dir.updateTokens(
        { id: a.id, ownerId: a.ownerId },
        {
          encAccessToken: enc,
          encRefreshToken: a.encRefreshToken,
          accessExpiresAt: clock.now() + 1_000_000,
          nextRefreshDueAt: clock.now() + 900_000,
          kmsKeyVersion: wrapper.keyVersion,
          scopes: a.scopes,
          status: 'active',
        },
      );
    };
    const r = await svc({ onDemandRefresh, safetyMarginMs: 0 }).getAccessToken({
      ownerId: OWNER_A,
      provider: 'google',
      alias: 'mail',
    });
    expect(r.accessToken).toBe('fresh-after-refresh');
    expect(acct.id).toBeDefined();
  });

  it('reports refresh_failed if the on-demand refresh does not clear staleness', async () => {
    await connect.connect({
      ownerId: OWNER_A,
      provider: 'google',
      alias: 'mail',
      token: token({
        accessToken: 'old',
        accessExpiresAt: clock.now() + 1000,
        providerAccountId: 'g-1',
      }),
    });
    clock.advance(2000);
    const onDemandRefresh = async () => {
      /* no-op: leaves the token stale */
    };
    await expect(
      svc({ onDemandRefresh, safetyMarginMs: 0 }).getAccessToken({
        ownerId: OWNER_A,
        provider: 'google',
        alias: 'mail',
      }),
    ).rejects.toMatchObject({ status: 'refresh_failed' });
  });

  it('lists accounts owner-scoped, sorted, and WITHOUT any token material', async () => {
    await connect.connect({
      ownerId: OWNER_A,
      provider: 'linear',
      alias: 'zeta',
      token: token({ accessToken: 's1', providerAccountId: 'lin-z', scopes: ['read'] }),
    });
    await connect.connect({
      ownerId: OWNER_A,
      provider: 'linear',
      alias: 'alpha',
      token: token({
        accessToken: 's2',
        providerAccountId: 'lin-a',
        accountEmail: 'a@example.com',
      }),
    });
    await connect.connect({
      ownerId: OWNER_B,
      provider: 'linear',
      alias: 'other',
      token: token({ accessToken: 's3', providerAccountId: 'lin-o' }),
    });

    const list = await svc().listAccounts(OWNER_A);
    expect(list.map((a) => a.alias)).toEqual(['alpha', 'zeta']); // sorted, owner A only
    const serialized = JSON.stringify(list);
    expect(serialized).not.toContain('s1');
    expect(serialized).not.toContain('s2');
    expect(serialized).not.toMatch(/enc|token/i);
  });
});

describe('the message an unusable account gives the assistant', () => {
  // Read mid-task by the model, which can fix it only if the message says how.
  it('tells it to reconnect under the same name, for every status that needs it', () => {
    for (const status of [
      'needs_reauth',
      'revoked',
      'reauth_required_system',
      'no_token',
      'token_expired',
    ]) {
      const message = new AccountUnavailableError('linear', 'work', status).message;
      expect(message, status).toMatch(/^Account "work" \(linear\) needs reconnecting: /);
      expect(message, status).toContain(
        'call roster_connect_account with provider "linear" and alias "work"',
      );
      expect(message, status).toContain('the same linear account as before');
      // Said in words, not as the internal status name.
      expect(message, status).not.toContain(status);
    }
  });

  it('says to try again first when a renewal did not go through', () => {
    const message = new AccountUnavailableError('gmail', 'personal', 'refresh_failed').message;
    expect(message).toMatch(/^Account "personal" \(gmail\) could not be renewed just now\./);
    expect(message).toContain(
      'Try again in a minute. If it keeps failing, call roster_connect_account',
    );
  });

  it('keeps the code and status that callers branch on', () => {
    const err = new AccountUnavailableError('linear', 'work', 'needs_reauth');
    expect(err).toMatchObject({ code: 'account_unavailable', status: 'needs_reauth' });
  });
});

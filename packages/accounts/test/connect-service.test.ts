import { describe, it, expect, beforeEach } from 'vitest';
import { LocalKeyWrapper, decryptToken, tokenBinding, type EncPayload } from '@roster/vault';
import { InMemoryAccountDirectory } from '@roster/testkit';
import {
  ConnectService,
  DuplicateAccountError,
  IdentityMismatchError,
  type OAuthTokenResult,
} from '../src/index';

const MASTER = Buffer.alloc(32, 2).toString('base64');
const OWNER = 'owner_1';

function token(partial: Partial<OAuthTokenResult> & { accessToken: string }): OAuthTokenResult {
  return {
    providerAccountId: 'acct-1',
    accountEmail: null,
    scopes: [],
    refreshToken: null,
    accessExpiresAt: null,
    ...partial,
  };
}

describe('ConnectService', () => {
  let dir: InMemoryAccountDirectory;
  let wrapper: LocalKeyWrapper;
  let connect: ConnectService;

  beforeEach(() => {
    dir = new InMemoryAccountDirectory();
    wrapper = new LocalKeyWrapper(MASTER);
    connect = new ConnectService({ directory: dir, wrapper });
  });

  it('stores the token as ciphertext, never plaintext', async () => {
    const acct = await connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'business',
      token: token({ accessToken: 'super-secret-token', providerAccountId: 'lin-1' }),
    });
    expect(acct.encAccessToken).toBeTruthy();
    expect(acct.encAccessToken).not.toContain('super-secret-token');
    // and it round-trips back to the original
    const round = await decryptToken(
      wrapper,
      JSON.parse(acct.encAccessToken!) as EncPayload,
      tokenBinding(acct, 'access'),
    );
    expect(round).toBe('super-secret-token');
  });

  it('persists scopes, email and provider account id', async () => {
    const acct = await connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'business',
      token: token({
        accessToken: 't',
        providerAccountId: 'lin-42',
        accountEmail: 'me@example.com',
        scopes: ['read', 'write'],
      }),
    });
    expect(acct.providerAccountId).toBe('lin-42');
    expect(acct.accountEmail).toBe('me@example.com');
    expect(acct.scopes).toEqual(['read', 'write']);
    expect(acct.status).toBe('active');
  });

  it('encrypts a refresh token when present, leaves it null otherwise', async () => {
    const withRt = await connect.connect({
      ownerId: OWNER,
      provider: 'google',
      alias: 'mail',
      token: token({
        accessToken: 'a',
        refreshToken: 'refresh-secret-value',
        providerAccountId: 'g-1',
      }),
    });
    expect(withRt.encRefreshToken).toBeTruthy();
    expect(withRt.encRefreshToken).not.toContain('refresh-secret-value');
    const roundRt = await decryptToken(
      wrapper,
      JSON.parse(withRt.encRefreshToken!) as EncPayload,
      tokenBinding(withRt, 'refresh'),
    );
    expect(roundRt).toBe('refresh-secret-value');

    const noRt = await connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'biz',
      token: token({ accessToken: 'a', refreshToken: null, providerAccountId: 'lin-1' }),
    });
    expect(noRt.encRefreshToken).toBeNull();
  });

  it('reconnecting the SAME identity updates tokens and bumps the version', async () => {
    const first = await connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'business',
      token: token({ accessToken: 'old', providerAccountId: 'lin-1' }),
    });
    const again = await connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'business',
      token: token({ accessToken: 'new', providerAccountId: 'lin-1' }),
    });
    expect(again.id).toBe(first.id); // same row, not a duplicate
    expect(again.tokenVersion).toBe(first.tokenVersion + 1);
    const round = await decryptToken(
      wrapper,
      JSON.parse(again.encAccessToken!) as EncPayload,
      tokenBinding(again, 'access'),
    );
    expect(round).toBe('new');
  });

  it('rejects a silent identity swap under a stable alias', async () => {
    await connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'business',
      token: token({ accessToken: 'a', providerAccountId: 'lin-1' }),
    });
    await expect(
      connect.connect({
        ownerId: OWNER,
        provider: 'linear',
        alias: 'business',
        token: token({ accessToken: 'b', providerAccountId: 'lin-DIFFERENT' }),
      }),
    ).rejects.toBeInstanceOf(IdentityMismatchError);
  });

  it('rejects connecting the same underlying account under a second alias', async () => {
    await connect.connect({
      ownerId: OWNER,
      provider: 'linear',
      alias: 'business',
      token: token({ accessToken: 'a', providerAccountId: 'lin-1' }),
    });
    await expect(
      connect.connect({
        ownerId: OWNER,
        provider: 'linear',
        alias: 'personal',
        token: token({ accessToken: 'a', providerAccountId: 'lin-1' }),
      }),
    ).rejects.toBeInstanceOf(DuplicateAccountError);
  });

  it('lets two different owners use the same alias and same provider account independently', async () => {
    const a = await connect.connect({
      ownerId: 'owner_a',
      provider: 'linear',
      alias: 'business',
      token: token({ accessToken: 'ta', providerAccountId: 'shared-acct' }),
    });
    const b = await connect.connect({
      ownerId: 'owner_b',
      provider: 'linear',
      alias: 'business',
      token: token({ accessToken: 'tb', providerAccountId: 'shared-acct' }),
    });
    expect(a.id).not.toBe(b.id);
    expect(a.ownerId).toBe('owner_a');
    expect(b.ownerId).toBe('owner_b');
  });
});

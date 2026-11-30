import { randomBytes } from 'node:crypto';
import { LocalKeyWrapper, encryptToken, tokenBinding } from '@roster/vault';
import type { AccountRecord, Clock } from '@roster/core-domain';

export function makeWrapper(): LocalKeyWrapper {
  return new LocalKeyWrapper(randomBytes(32).toString('base64'));
}

export async function seedAccount(
  wrapper: LocalKeyWrapper,
  clock: Clock,
  opts: {
    id: string;
    provider: string;
    refreshToken: string;
    accessToken?: string;
    accessTtlMs: number;
    safetyMarginMs: number;
    refreshWindowMs?: number | null;
  },
): Promise<AccountRecord> {
  const account = {
    ownerId: 'user_1',
    provider: opts.provider,
    providerAccountId: `acct-${opts.id}`,
  };
  const enc = JSON.stringify(
    await encryptToken(wrapper, opts.refreshToken, tokenBinding(account, 'refresh')),
  );
  const encAccess = JSON.stringify(
    await encryptToken(
      wrapper,
      opts.accessToken ?? `access-for-${opts.id}`,
      tokenBinding(account, 'access'),
    ),
  );
  const now = clock.now();
  return {
    id: opts.id,
    ...account,
    alias: opts.id,
    encRefreshToken: enc,
    encAccessToken: encAccess,
    kmsKeyVersion: wrapper.keyVersion,
    tokenVersion: 1,
    accessExpiresAt: now + opts.accessTtlMs,
    refreshExpiresAt: opts.refreshWindowMs == null ? null : now + opts.refreshWindowMs,
    nextRefreshDueAt: now + opts.accessTtlMs - opts.safetyMarginMs,
    status: 'active',
    refreshLeaseUntil: null,
  };
}

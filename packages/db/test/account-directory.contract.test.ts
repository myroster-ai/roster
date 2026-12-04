/**
 * One contract, both implementations.
 *
 * The in-memory double claims to enforce "the same owner-scoped uniqueness as
 * the real Postgres schema". Until now nothing checked that claim — and the
 * Linear tool-name bug already showed what fake-only testing hides. So the same
 * suite runs against both, and any behaviour the double gets wrong shows up as
 * a diff between two named runs rather than as a surprise in production.
 *
 * Postgres is exercised only when ROSTER_TEST_DATABASE_URL is set, so the
 * default `pnpm run check` stays hermetic:
 *
 *   docker run --rm -d -p 55432:5432 -e POSTGRES_PASSWORD=roster \
 *     -e POSTGRES_DB=roster --name roster-test-pg postgres:16
 *   ROSTER_TEST_DATABASE_URL=postgres://postgres:roster@127.0.0.1:55432/roster \
 *     pnpm vitest run packages/db
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { AccountDirectory, NewAccount } from '@roster/core-domain';
import { InMemoryAccountDirectory } from '@roster/testkit';
import { createDb, PostgresAccountDirectory, type DbHandle } from '../src';

const PG_URL = process.env.ROSTER_TEST_DATABASE_URL;

// owner_id is a uuid column, so owners must be uuids in BOTH implementations —
// otherwise the double accepts ids Postgres would reject.
const OWNER_A = '11111111-1111-4111-8111-111111111111';
const OWNER_B = '22222222-2222-4222-8222-222222222222';

function newAccount(over: Partial<NewAccount> = {}): NewAccount {
  return {
    ownerId: OWNER_A,
    provider: 'linear',
    alias: 'business',
    providerAccountId: 'acct-1',
    accountEmail: 'work@example.com',
    scopes: ['read'],
    encAccessToken: '{"ct":"ciphertext-a"}',
    encRefreshToken: null,
    accessExpiresAt: null,
    nextRefreshDueAt: null,
    kmsKeyVersion: 'local:v1',
    ...over,
  };
}

interface Impl {
  name: string;
  setupAll?: () => Promise<void>;
  reset: () => Promise<AccountDirectory>;
  teardownAll?: () => Promise<void>;
}

const inMemory: Impl = {
  name: 'InMemoryAccountDirectory',
  reset: async () => new InMemoryAccountDirectory(),
};

let handle: DbHandle | undefined;
// One admin connection for the whole file. Opening one per `beforeEach` cost a
// TCP handshake per test and, against a remote database, dominated the runtime.
let admin: Awaited<ReturnType<typeof openAdmin>> | undefined;

async function openAdmin() {
  const { default: postgres } = await import('postgres');
  return postgres(PG_URL as string, { max: 1, onnotice: () => {} });
}

const postgresImpl: Impl = {
  name: 'PostgresAccountDirectory',
  setupAll: async () => {
    admin = await openAdmin();
    handle = createDb(PG_URL as string, { max: 2 });
  },
  reset: async () => {
    // Scoped DELETE, never TRUNCATE. ROSTER_TEST_DATABASE_URL may well point at
    // the same database as DATABASE_URL — a bare TRUNCATE would then wipe real
    // accounts on every `beforeEach`. Only this suite's owners are touched.
    await (admin as NonNullable<typeof admin>).unsafe(
      'DELETE FROM connected_accounts WHERE owner_id = ANY($1::uuid[])',
      [[OWNER_A, OWNER_B]],
    );
    return new PostgresAccountDirectory((handle as DbHandle).db);
  },
  teardownAll: async () => {
    await handle?.close();
    await admin?.end({ timeout: 5 });
    handle = undefined;
    admin = undefined;
  },
};

const impls: Impl[] = [inMemory, ...(PG_URL ? [postgresImpl] : [])];

if (!PG_URL) {
  // Locally, skipping is a convenience: `pnpm run check` stays hermetic and the
  // warning keeps a green run from reading as "Postgres passed".
  //
  // In CI it is a configuration error, and a silent one — the suite would exit 0
  // having proven nothing about the implementation that actually ships. Failing
  // here puts the invariant in the code, where removing the service or renaming
  // the variable breaks the build, rather than in a YAML assertion that has to
  // remember to check.
  if (process.env.CI) {
    throw new Error(
      'ROSTER_TEST_DATABASE_URL is unset in CI. The AccountDirectory contract ' +
        'suite would skip PostgresAccountDirectory and still pass. Start a Postgres ' +
        'service and set the variable (see .github/workflows/ci.yml).',
    );
  }
  // eslint-disable-next-line no-console
  console.warn('[contract] ROSTER_TEST_DATABASE_URL unset — Postgres implementation NOT verified');
}

for (const impl of impls) {
  describe(`AccountDirectory contract — ${impl.name}`, () => {
    let dir: AccountDirectory;

    beforeAll(async () => {
      await impl.setupAll?.();
    }, 30_000);
    afterAll(async () => {
      await impl.teardownAll?.();
    });
    beforeEach(async () => {
      dir = await impl.reset();
    });

    it('round-trips an inserted account', async () => {
      const created = await dir.insert(newAccount());
      expect(created.id).toBeTruthy();
      expect(created.tokenVersion).toBe(1);
      expect(created.status).toBe('active');

      const found = await dir.findByAlias({
        ownerId: OWNER_A,
        provider: 'linear',
        alias: 'business',
      });
      expect(found?.id).toBe(created.id);
      expect(found?.encAccessToken).toBe('{"ct":"ciphertext-a"}');
      expect(found?.scopes).toEqual(['read']);
      expect(found?.accountEmail).toBe('work@example.com');
    });

    it('preserves a null expiry and round-trips a real one to the millisecond', async () => {
      const noExpiry = await dir.insert(newAccount());
      expect(noExpiry.accessExpiresAt).toBeNull();

      // Deliberately NOT a whole second: a round value survives even if the
      // column were declared timestamp(0), so it would prove nothing. The
      // non-zero millisecond component fails the test if precision is lost.
      const at = 1_900_000_000_456;
      await dir.insert(
        newAccount({ alias: 'other', providerAccountId: 'acct-2', accessExpiresAt: at }),
      );
      const found = await dir.findByAlias({ ownerId: OWNER_A, provider: 'linear', alias: 'other' });
      expect(found?.accessExpiresAt).toBe(at);
    });

    it('scopes every lookup to the owner', async () => {
      await dir.insert(newAccount());

      expect(
        await dir.findByAlias({ ownerId: OWNER_B, provider: 'linear', alias: 'business' }),
      ).toBeUndefined();
      expect(await dir.findByProviderAccount(OWNER_B, 'linear', 'acct-1')).toBeUndefined();
      expect(await dir.listByOwner(OWNER_B)).toEqual([]);
      expect(await dir.listByOwner(OWNER_A)).toHaveLength(1);
    });

    it('lets two owners use the same alias and the same provider account', async () => {
      await dir.insert(newAccount());
      await dir.insert(newAccount({ ownerId: OWNER_B }));

      const a = await dir.findByAlias({ ownerId: OWNER_A, provider: 'linear', alias: 'business' });
      const b = await dir.findByAlias({ ownerId: OWNER_B, provider: 'linear', alias: 'business' });
      expect(a?.id).not.toBe(b?.id);
    });

    it('rejects a duplicate (owner, provider, alias)', async () => {
      await dir.insert(newAccount());
      await expect(dir.insert(newAccount({ providerAccountId: 'acct-different' }))).rejects.toThrow(
        /unique violation/i,
      );
    });

    it('rejects a duplicate (owner, provider, provider_account_id)', async () => {
      await dir.insert(newAccount());
      await expect(dir.insert(newAccount({ alias: 'second-alias' }))).rejects.toThrow(
        /unique violation/i,
      );
    });

    it('allows the same alias under a different provider', async () => {
      await dir.insert(newAccount());
      await dir.insert(newAccount({ provider: 'notion', providerAccountId: 'notion-1' }));
      expect(await dir.listByOwner(OWNER_A)).toHaveLength(2);
    });

    it('lists by owner in a stable alias order', async () => {
      await dir.insert(newAccount({ alias: 'zeta', providerAccountId: 'acct-z' }));
      await dir.insert(newAccount({ alias: 'business', providerAccountId: 'acct-b' }));
      await dir.insert(newAccount({ alias: 'personal', providerAccountId: 'acct-p' }));
      expect((await dir.listByOwner(OWNER_A)).map((a) => a.alias)).toEqual([
        'business',
        'personal',
        'zeta',
      ]);
    });

    it('updates token material and bumps the version', async () => {
      const created = await dir.insert(newAccount());
      await dir.updateTokens(
        { id: created.id, ownerId: OWNER_A },
        {
          encAccessToken: '{"ct":"ciphertext-b"}',
          encRefreshToken: '{"ct":"refresh-b"}',
          accessExpiresAt: 1_800_000_000_000,
          nextRefreshDueAt: null,
          kmsKeyVersion: 'local:v2',
          scopes: ['read', 'write'],
          status: 'active',
        },
      );

      const found = await dir.findByAlias({
        ownerId: OWNER_A,
        provider: 'linear',
        alias: 'business',
      });
      expect(found?.encAccessToken).toBe('{"ct":"ciphertext-b"}');
      expect(found?.encRefreshToken).toBe('{"ct":"refresh-b"}');
      expect(found?.accessExpiresAt).toBe(1_800_000_000_000);
      expect(found?.kmsKeyVersion).toBe('local:v2');
      expect(found?.scopes).toEqual(['read', 'write']);
      expect(found?.tokenVersion).toBe(2);
    });

    it('carries a non-active status through', async () => {
      const created = await dir.insert(newAccount());
      await dir.updateTokens(
        { id: created.id, ownerId: OWNER_A },
        {
          encAccessToken: null,
          encRefreshToken: null,
          accessExpiresAt: null,
          nextRefreshDueAt: null,
          kmsKeyVersion: 'local:v1',
          scopes: [],
          status: 'needs_reauth',
        },
      );
      const found = await dir.findByAlias({
        ownerId: OWNER_A,
        provider: 'linear',
        alias: 'business',
      });
      expect(found?.status).toBe('needs_reauth');
      expect(found?.encAccessToken).toBeNull();
    });

    it('rejects updating an account that does not exist', async () => {
      await expect(
        dir.updateTokens(
          { id: '00000000-0000-4000-8000-000000000000', ownerId: OWNER_A },
          {
            encAccessToken: null,
            encRefreshToken: null,
            accessExpiresAt: null,
            nextRefreshDueAt: null,
            kmsKeyVersion: 'local:v1',
            scopes: [],
            status: 'active',
          },
        ),
      ).rejects.toThrow();
    });

    it('hides a disconnected account and drops its token material', async () => {
      const created = await dir.insert(newAccount());
      await dir.disconnect({ id: created.id, ownerId: OWNER_A });

      expect(
        await dir.findByAlias({ ownerId: OWNER_A, provider: 'linear', alias: 'business' }),
      ).toBeUndefined();
      expect(await dir.findByProviderAccount(OWNER_A, 'linear', 'acct-1')).toBeUndefined();
      expect(await dir.listByOwner(OWNER_A)).toEqual([]);
    });

    it('frees the alias AND the provider account for reconnection', async () => {
      // This is what the partial indexes (`WHERE deleted_at IS NULL`) exist for:
      // a disconnected account must not permanently reserve its own alias.
      const created = await dir.insert(newAccount());
      await dir.disconnect({ id: created.id, ownerId: OWNER_A });

      const again = await dir.insert(newAccount());
      expect(again.id).not.toBe(created.id);
      expect(again.tokenVersion).toBe(1);
      expect((await dir.listByOwner(OWNER_A)).map((a) => a.alias)).toEqual(['business']);
    });

    it('refuses a cross-owner disconnect', async () => {
      const created = await dir.insert(newAccount());
      await expect(dir.disconnect({ id: created.id, ownerId: OWNER_B })).rejects.toThrow();
      // Still there, untouched.
      expect(
        await dir.findByAlias({ ownerId: OWNER_A, provider: 'linear', alias: 'business' }),
      ).toBeDefined();
    });

    it('renames an account and keeps everything else', async () => {
      const created = await dir.insert(newAccount());
      await dir.rename({ id: created.id, ownerId: OWNER_A }, 'acme');

      const renamed = await dir.findByAlias({
        ownerId: OWNER_A,
        provider: 'linear',
        alias: 'acme',
      });
      expect(renamed).toMatchObject({
        id: created.id,
        providerAccountId: 'acct-1',
        encAccessToken: created.encAccessToken,
        tokenVersion: created.tokenVersion,
      });
      expect(
        await dir.findByAlias({ ownerId: OWNER_A, provider: 'linear', alias: 'business' }),
      ).toBeUndefined();
    });

    it('frees the old name for another account', async () => {
      const created = await dir.insert(newAccount());
      await dir.rename({ id: created.id, ownerId: OWNER_A }, 'acme');
      await dir.insert(newAccount({ providerAccountId: 'acct-2' }));
      expect((await dir.listByOwner(OWNER_A)).map((a) => a.alias)).toEqual(['acme', 'business']);
    });

    it('refuses a name the owner already uses for that provider', async () => {
      const first = await dir.insert(newAccount());
      await dir.insert(newAccount({ alias: 'personal', providerAccountId: 'acct-2' }));
      await expect(dir.rename({ id: first.id, ownerId: OWNER_A }, 'personal')).rejects.toThrow(
        /unique violation/,
      );
      expect((await dir.listByOwner(OWNER_A)).map((a) => a.alias)).toEqual([
        'business',
        'personal',
      ]);
    });

    it('allows the same name for another provider or another owner', async () => {
      const first = await dir.insert(newAccount());
      await dir.insert(newAccount({ provider: 'slack', alias: 'acme' }));
      await dir.insert(newAccount({ ownerId: OWNER_B, alias: 'acme' }));
      await dir.rename({ id: first.id, ownerId: OWNER_A }, 'acme');
      expect(
        await dir.findByAlias({ ownerId: OWNER_A, provider: 'linear', alias: 'acme' }),
      ).toBeDefined();
    });

    it('refuses a cross-owner rename, and one of a disconnected account', async () => {
      const created = await dir.insert(newAccount());
      await expect(dir.rename({ id: created.id, ownerId: OWNER_B }, 'stolen')).rejects.toThrow();
      expect(
        await dir.findByAlias({ ownerId: OWNER_A, provider: 'linear', alias: 'business' }),
      ).toBeDefined();
      await dir.disconnect({ id: created.id, ownerId: OWNER_A });
      await expect(dir.rename({ id: created.id, ownerId: OWNER_A }, 'again')).rejects.toThrow();
    });

    it('starts a new account at write mode "ask"', async () => {
      const created = await dir.insert(newAccount());
      expect(created.writeMode).toBe('ask');
      expect(
        (await dir.findByAlias({ ownerId: OWNER_A, provider: 'linear', alias: 'business' }))
          ?.writeMode,
      ).toBe('ask');
    });

    it('sets the write mode and keeps everything else', async () => {
      const created = await dir.insert(newAccount());
      await dir.setWriteMode({ id: created.id, ownerId: OWNER_A }, 'read-only');

      const after = await dir.findByAlias({
        ownerId: OWNER_A,
        provider: 'linear',
        alias: 'business',
      });
      expect(after).toMatchObject({
        id: created.id,
        writeMode: 'read-only',
        encAccessToken: created.encAccessToken,
        tokenVersion: created.tokenVersion,
        status: created.status,
      });

      await dir.setWriteMode({ id: created.id, ownerId: OWNER_A }, 'ask');
      expect((await dir.listByOwner(OWNER_A))[0]?.writeMode).toBe('ask');
    });

    it('stores every write mode, trusted included', async () => {
      // On Postgres this needs 0002's wider check constraint.
      const created = await dir.insert(newAccount());
      for (const mode of ['trusted', 'read-only', 'ask'] as const) {
        await dir.setWriteMode({ id: created.id, ownerId: OWNER_A }, mode);
        expect((await dir.listByOwner(OWNER_A))[0]?.writeMode, mode).toBe(mode);
      }
    });

    it('refuses a cross-owner write mode change, and one on a disconnected account', async () => {
      const created = await dir.insert(newAccount());
      await expect(
        dir.setWriteMode({ id: created.id, ownerId: OWNER_B }, 'read-only'),
      ).rejects.toThrow();
      expect(
        (await dir.findByAlias({ ownerId: OWNER_A, provider: 'linear', alias: 'business' }))
          ?.writeMode,
      ).toBe('ask');
      await dir.disconnect({ id: created.id, ownerId: OWNER_A });
      await expect(
        dir.setWriteMode({ id: created.id, ownerId: OWNER_A }, 'read-only'),
      ).rejects.toThrow();
    });

    it('refuses to disconnect twice', async () => {
      const created = await dir.insert(newAccount());
      await dir.disconnect({ id: created.id, ownerId: OWNER_A });
      await expect(dir.disconnect({ id: created.id, ownerId: OWNER_A })).rejects.toThrow();
    });

    it('refuses to update a disconnected account', async () => {
      const created = await dir.insert(newAccount());
      await dir.disconnect({ id: created.id, ownerId: OWNER_A });
      await expect(
        dir.updateTokens(
          { id: created.id, ownerId: OWNER_A },
          {
            encAccessToken: '{"ct":"x"}',
            encRefreshToken: null,
            accessExpiresAt: null,
            nextRefreshDueAt: null,
            kmsKeyVersion: 'local:v1',
            scopes: [],
            status: 'active',
          },
        ),
      ).rejects.toThrow();
    });

    it('refuses a cross-owner token update and leaves the row untouched', async () => {
      // The cross-tenant write boundary. Owner B holds a valid account id
      // belonging to owner A — knowing the id must not be enough to overwrite it.
      const created = await dir.insert(newAccount());

      await expect(
        dir.updateTokens(
          { id: created.id, ownerId: OWNER_B },
          {
            encAccessToken: '{"ct":"attacker"}',
            encRefreshToken: null,
            accessExpiresAt: null,
            nextRefreshDueAt: null,
            kmsKeyVersion: 'evil:v1',
            scopes: ['write'],
            status: 'active',
          },
        ),
      ).rejects.toThrow();

      // Rejection alone is not enough — prove nothing was written.
      const found = await dir.findByAlias({
        ownerId: OWNER_A,
        provider: 'linear',
        alias: 'business',
      });
      expect(found?.encAccessToken).toBe('{"ct":"ciphertext-a"}');
      expect(found?.kmsKeyVersion).toBe('local:v1');
      expect(found?.scopes).toEqual(['read']);
      expect(found?.tokenVersion).toBe(1);
    });
  });
}

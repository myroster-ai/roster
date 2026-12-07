/**
 * One contract, both implementations, for the passkeys that approve changes.
 * Then, on Postgres only, the per-tenant boundary on the new table, as the
 * gateway's own role sees it.
 *
 * Postgres is exercised only when ROSTER_TEST_DATABASE_URL is set; see
 * account-directory.contract.test.ts for how to start one.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  InMemoryPasskeyStore,
  PasskeyAlreadyRegisteredError,
  PasskeyLinkUsedError,
  PostgresPasskeyStore,
  type DbHandle,
  type NewPasskey,
  type PasskeyStore,
} from '../src';

const PG_URL = process.env.ROSTER_TEST_DATABASE_URL;

const OWNER_A = '33333333-3333-4333-8333-333333333333';
const OWNER_B = '44444444-4444-4444-8444-444444444444';

let serial = 0;
function newPasskey(over: Partial<NewPasskey> = {}): NewPasskey {
  serial += 1;
  return {
    ownerId: OWNER_A,
    credentialId: `cred-${serial}-${Date.now()}`,
    publicKey: 'pQECAyYgASFYIA',
    signCount: 0,
    transports: ['internal', 'hybrid'],
    label: 'MacBook',
    enrollmentId: `enroll-${serial}-${Date.now()}`,
    ...over,
  };
}

interface Impl {
  name: string;
  setupAll?: () => Promise<void>;
  reset: () => Promise<PasskeyStore>;
  teardownAll?: () => Promise<void>;
}

let handle: DbHandle | undefined;
let admin: Awaited<ReturnType<typeof openAdmin>> | undefined;

async function openAdmin() {
  const { default: postgres } = await import('postgres');
  return postgres(PG_URL as string, { max: 1, onnotice: () => {} });
}

/** Scoped to this suite's owners, never a TRUNCATE: see account-directory's suite. */
async function clearOwners(): Promise<void> {
  const db = admin as NonNullable<typeof admin>;
  await db.unsafe('DELETE FROM audit_log WHERE owner_id = ANY($1::uuid[])', [[OWNER_A, OWNER_B]]);
  await db.unsafe('DELETE FROM approver_passkeys WHERE owner_id = ANY($1::uuid[])', [
    [OWNER_A, OWNER_B],
  ]);
}

const impls: Impl[] = [
  { name: 'InMemoryPasskeyStore', reset: async () => new InMemoryPasskeyStore() },
  ...(PG_URL
    ? [
        {
          name: 'PostgresPasskeyStore',
          setupAll: async () => {
            admin = await openAdmin();
            handle = createDb(PG_URL, { max: 2 });
          },
          reset: async () => {
            await clearOwners();
            return new PostgresPasskeyStore((handle as DbHandle).db);
          },
          teardownAll: async () => {
            await handle?.close();
            await admin?.end({ timeout: 5 });
            handle = undefined;
            admin = undefined;
          },
        },
      ]
    : []),
];

if (!PG_URL && process.env.CI) {
  throw new Error(
    'ROSTER_TEST_DATABASE_URL is unset in CI. The PasskeyStore contract suite would ' +
      'skip PostgresPasskeyStore and still pass.',
  );
}

for (const impl of impls) {
  describe(`PasskeyStore contract — ${impl.name}`, () => {
    let store: PasskeyStore;

    beforeAll(async () => {
      await impl.setupAll?.();
    }, 30_000);
    afterAll(async () => {
      await impl.teardownAll?.();
    });
    beforeEach(async () => {
      store = await impl.reset();
    });

    it('has none until one is added, and only for its owner', async () => {
      expect(await store.hasAny(OWNER_A)).toBe(false);
      await store.add(newPasskey());
      expect(await store.hasAny(OWNER_A)).toBe(true);
      expect(await store.hasAny(OWNER_B)).toBe(false);
      expect(await store.list(OWNER_B)).toEqual([]);
    });

    it('lists what was registered, oldest first', async () => {
      const first = newPasskey({ label: 'MacBook' });
      const second = newPasskey({ label: 'Phone', transports: ['hybrid'], signCount: 7 });
      await store.add(first);
      await store.add(second);
      const listed = await store.list(OWNER_A);
      expect(listed.map((p) => p.label)).toEqual(['MacBook', 'Phone']);
      expect(listed[1]).toMatchObject({
        credentialId: second.credentialId,
        publicKey: second.publicKey,
        signCount: 7,
        transports: ['hybrid'],
        lastUsedAt: null,
      });
      expect(listed[1]?.createdAt).toBeInstanceOf(Date);
    });

    it('registers once per link, even after the passkey is removed', async () => {
      const passkey = newPasskey();
      await store.add(passkey);
      await expect(
        store.add(newPasskey({ enrollmentId: passkey.enrollmentId })),
      ).rejects.toBeInstanceOf(PasskeyLinkUsedError);
      await store.removeAll(OWNER_A, new Date());
      await expect(
        store.add(newPasskey({ enrollmentId: passkey.enrollmentId })),
      ).rejects.toBeInstanceOf(PasskeyLinkUsedError);
    });

    it('replaces the other passkeys in one step, and keeps them when the new one is refused', async () => {
      const old = newPasskey({ label: 'old' });
      await store.add(old);
      const used = newPasskey({ label: 'refused', enrollmentId: old.enrollmentId });
      await expect(store.add(used, { replace: true })).rejects.toBeInstanceOf(PasskeyLinkUsedError);
      expect((await store.list(OWNER_A)).map((p) => p.label)).toEqual(['old']);
      await store.add(newPasskey({ label: 'new' }), { replace: true });
      expect((await store.list(OWNER_A)).map((p) => p.label)).toEqual(['new']);
      await store.add(newPasskey({ ownerId: OWNER_B, label: 'bob' }), { replace: true });
      expect((await store.list(OWNER_A)).map((p) => p.label)).toEqual(['new']);
    });

    it('refuses the same passkey twice', async () => {
      const passkey = newPasskey();
      await store.add(passkey);
      await expect(
        store.add(newPasskey({ credentialId: passkey.credentialId })),
      ).rejects.toBeInstanceOf(PasskeyAlreadyRegisteredError);
    });

    it('records a use, and the counter never goes back', async () => {
      const passkey = newPasskey({ signCount: 5 });
      await store.add(passkey);
      const at = new Date('2026-12-07T10:00:00Z');
      expect(await store.recordUse(OWNER_A, passkey.credentialId, 9, at)).toBe(true);
      expect(await store.recordUse(OWNER_A, passkey.credentialId, 3, at)).toBe(true);
      const [used] = await store.list(OWNER_A);
      expect(used?.signCount).toBe(9);
      expect(used?.lastUsedAt?.toISOString()).toBe(at.toISOString());
    });

    it("does not record a use of another person's passkey or a removed one", async () => {
      const passkey = newPasskey();
      await store.add(passkey);
      expect(await store.recordUse(OWNER_B, passkey.credentialId, 1, new Date())).toBe(false);
      await store.removeAll(OWNER_A, new Date());
      expect(await store.recordUse(OWNER_A, passkey.credentialId, 1, new Date())).toBe(false);
    });

    it('removes with a reset link once, even when there was nothing to remove', async () => {
      await store.add(newPasskey({ label: 'old' }));
      expect(await store.removeAll(OWNER_A, new Date(), 'reset-1')).toBe(1);
      await store.add(newPasskey({ label: 'new' }));
      await expect(store.removeAll(OWNER_A, new Date(), 'reset-1')).rejects.toBeInstanceOf(
        PasskeyLinkUsedError,
      );
      expect((await store.list(OWNER_A)).map((p) => p.label)).toEqual(['new']);
      expect(await store.removeAll(OWNER_B, new Date(), 'reset-2')).toBe(0);
      await expect(store.removeAll(OWNER_B, new Date(), 'reset-2')).rejects.toBeInstanceOf(
        PasskeyLinkUsedError,
      );
    });

    it("removes all of one person's passkeys, and no one else's", async () => {
      await store.add(newPasskey());
      await store.add(newPasskey());
      await store.add(newPasskey({ ownerId: OWNER_B }));
      expect(await store.removeAll(OWNER_A, new Date())).toBe(2);
      expect(await store.hasAny(OWNER_A)).toBe(false);
      expect(await store.list(OWNER_A)).toEqual([]);
      expect(await store.hasAny(OWNER_B)).toBe(true);
      expect(await store.removeAll(OWNER_A, new Date())).toBe(0);
    });
  });
}

const pgSuite = PG_URL ? describe : describe.skip;

pgSuite('per-tenant RLS on approver_passkeys, as the gateway role', () => {
  beforeAll(async () => {
    admin = await openAdmin();
  });
  afterAll(async () => {
    await admin?.end({ timeout: 5 });
    admin = undefined;
  });
  beforeEach(async () => {
    await clearOwners();
    // Seeded as the superuser, which bypasses RLS: rows the app role must NOT reach.
    for (const [owner, cred] of [
      [OWNER_A, 'rls-cred-a'],
      [OWNER_B, 'rls-cred-b'],
    ] as const) {
      await (admin as NonNullable<typeof admin>).unsafe(
        `INSERT INTO approver_passkeys
           (owner_id, credential_id, public_key, label, enrollment_id)
         VALUES ($1, $2, 'pk', 'seed', $3)`,
        [owner, cred, `rls-enroll-${cred}`],
      );
    }
  });

  async function asApp<T>(
    ownerId: string | null,
    fn: (tx: NonNullable<typeof admin>) => Promise<T>,
  ): Promise<T> {
    return (admin as NonNullable<typeof admin>).begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE roster_app');
      if (ownerId !== null) await tx`select set_config('roster.owner_id', ${ownerId}, true)`;
      return fn(tx as unknown as NonNullable<typeof admin>);
    }) as Promise<T>;
  }

  it('shows a person only their own passkeys, with no where clause at all', async () => {
    const rows = await asApp(OWNER_A, (tx) => tx`select credential_id from approver_passkeys`);
    expect(rows.map((r) => r.credential_id)).toEqual(['rls-cred-a']);
  });

  it('shows nothing when no owner was set (fails closed)', async () => {
    const rows = await asApp(null, (tx) => tx`select credential_id from approver_passkeys`);
    expect(rows).toHaveLength(0);
  });

  it("refuses to register a passkey in another person's name", async () => {
    await expect(
      asApp(
        OWNER_A,
        (tx) => tx`insert into approver_passkeys
          (owner_id, credential_id, public_key, label, enrollment_id)
          values (${OWNER_B}, 'planted', 'pk', 'x', 'planted-enroll')`,
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("cannot remove another person's passkeys", async () => {
    await asApp(OWNER_A, (tx) => tx`update approver_passkeys set removed_at = now()`);
    const [bob] = await (admin as NonNullable<typeof admin>)`
      select removed_at from approver_passkeys where owner_id = ${OWNER_B}`;
    expect(bob?.removed_at).toBeNull();
  });

  it('cannot delete a passkey row at all', async () => {
    await expect(asApp(OWNER_A, (tx) => tx`delete from approver_passkeys`)).rejects.toThrow(
      /permission denied/,
    );
  });
});

/**
 * Per-tenant row-level security.
 *
 * Until migration 0005 the policy was `USING (true)`: RLS was ENABLED, which
 * reads like protection in a schema dump, while dividing nothing. `roster_app`
 * could read every owner's rows, so the only thing separating tenants was the
 * `WHERE owner_id = …` hand-written in each statement.
 *
 * The property under test is therefore not "does the WHERE clause work" — it
 * always did. It is: **when the application forgets, does the database still
 * refuse?** So the central case here runs a deliberately WHERE-less
 * `SELECT * FROM connected_accounts` and asserts it comes back scoped anyway.
 *
 * These run under `SET LOCAL ROLE roster_app`, because RLS does not apply to a
 * superuser or to the table owner. That exemption is not a test artefact — it is
 * why this suite exists in this shape, and why the gateway warns at startup when
 * it is connected as a role that bypasses RLS: policies that look correct in the
 * schema protect nothing at all until DATABASE_URL points at `roster_app`.
 *
 *   docker run --rm -d -p 55432:5432 -e POSTGRES_PASSWORD=roster \
 *     -e POSTGRES_DB=roster --name roster-test-pg postgres:16
 *   ROSTER_TEST_DATABASE_URL=postgres://postgres:roster@127.0.0.1:55432/roster \
 *     pnpm vitest run packages/db
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  checkSweepCapability,
  decidePosture,
  decideSweep,
  describeRlsPosture,
  type RlsCatalogRow,
  type SweepCatalogRow,
} from '../src/rls-posture';
import { createDb } from '../src/client';

const PG_URL = process.env.ROSTER_TEST_DATABASE_URL;

const ALICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const suite = PG_URL ? describe : describe.skip;
if (!PG_URL) {
  if (process.env.CI) {
    throw new Error(
      'ROSTER_TEST_DATABASE_URL is unset in CI. The tenant-isolation suite would ' +
        'skip and still pass — reporting green for a boundary nobody checked.',
    );
  }
  // eslint-disable-next-line no-console
  console.warn('[contract] ROSTER_TEST_DATABASE_URL unset — tenant RLS NOT verified');
}

suite('per-tenant RLS on connected_accounts', () => {
  let sql: postgres.Sql;

  beforeAll(async () => {
    sql = postgres(PG_URL as string, { prepare: false, max: 2, onnotice: () => {} });
  });

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await sql.unsafe('DELETE FROM audit_log WHERE owner_id = ANY($1::uuid[])', [[ALICE, BOB]]);
    await sql.unsafe('DELETE FROM connected_accounts WHERE owner_id = ANY($1::uuid[])', [
      [ALICE, BOB],
    ]);
    // Seeded as the superuser, which bypasses RLS — the point is to create rows
    // the app role must NOT be able to reach.
    const seeds: Array<[string, string]> = [
      [ALICE, 'alice-work'],
      [BOB, 'bob-work'],
    ];
    for (const [owner, alias] of seeds) {
      await sql.unsafe(
        `INSERT INTO connected_accounts
           (owner_id, provider, alias, provider_account_id, scopes, kms_key_version)
         VALUES ($1,'linear',$2,$3,'{}'::text[],'local:v1')`,
        [owner, alias, `pa-${alias}`],
      );
    }
  });

  /** Run as the gateway's role, with the owner set exactly as the app sets it. */
  async function asApp<T>(
    ownerId: string | null,
    fn: (tx: postgres.TransactionSql) => Promise<T>,
  ): Promise<T> {
    return sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE roster_app');
      if (ownerId !== null) {
        await tx`select set_config('roster.owner_id', ${ownerId}, true)`;
      }
      return fn(tx);
    }) as Promise<T>;
  }

  it('shows a tenant only its own rows — with NO where clause at all', async () => {
    // The whole point. This query has no owner predicate; a developer who
    // forgot one would write exactly this, and before 0005 it returned every
    // tenant's credentials.
    const rows = await asApp(ALICE, (tx) => tx`select alias from connected_accounts`);
    expect(rows.map((r) => r.alias)).toEqual(['alice-work']);
  });

  it('returns nothing for a foreign row even when asked for it by id', async () => {
    const [bob] = await sql`select id from connected_accounts where owner_id = ${BOB}`;
    const rows = await asApp(
      ALICE,
      (tx) => tx`select alias from connected_accounts where id = ${bob!.id}`,
    );
    // Not "not authorised" — invisible. An error would confirm the row exists.
    expect(rows).toHaveLength(0);
  });

  it('sees NOTHING when the owner setting was never applied (fails closed)', async () => {
    // A code path that forgets `withOwner` must degrade to an empty result, not
    // to unrestricted access.
    const rows = await asApp(null, (tx) => tx`select alias from connected_accounts`);
    expect(rows).toHaveLength(0);
  });

  it('refuses an UPDATE aimed at another tenant, rather than silently applying it', async () => {
    const [bob] = await sql`select id from connected_accounts where owner_id = ${BOB}`;
    await asApp(
      ALICE,
      (tx) => tx`update connected_accounts set alias = 'stolen' where id = ${bob!.id}`,
    );
    // The row is invisible to Alice, so the UPDATE matches nothing.
    const [after] = await sql`select alias from connected_accounts where id = ${bob!.id}`;
    expect(after!.alias).toBe('bob-work');
  });

  it('refuses an INSERT that claims another tenant owns the row', async () => {
    // WITH CHECK, not just USING. Without it the policy would filter reads while
    // permitting write-only cross-tenant access, which is the harder half to
    // notice — nothing looks wrong until the other tenant sees a row appear.
    await expect(
      asApp(
        ALICE,
        (tx) => tx`
          insert into connected_accounts
            (owner_id, provider, alias, provider_account_id, scopes, kms_key_version)
          values (${BOB}, 'linear', 'planted', 'pa-planted', '{}'::text[], 'local:v1')`,
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it('still lets a tenant read and write its own rows', async () => {
    await asApp(
      ALICE,
      (tx) => tx`update connected_accounts set alias = 'alice-renamed' where owner_id = ${ALICE}`,
    );
    const rows = await asApp(ALICE, (tx) => tx`select alias from connected_accounts`);
    expect(rows.map((r) => r.alias)).toEqual(['alice-renamed']);
  });
});

suite('per-tenant RLS on audit_log', () => {
  let sql: postgres.Sql;

  beforeAll(async () => {
    sql = postgres(PG_URL as string, { prepare: false, max: 2, onnotice: () => {} });
  });
  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await sql.unsafe('DELETE FROM audit_log WHERE owner_id = ANY($1::uuid[])', [[ALICE, BOB]]);
    for (const owner of [ALICE, BOB]) {
      await sql.unsafe(`INSERT INTO audit_log (owner_id, action) VALUES ($1,'account.connected')`, [
        owner,
      ]);
    }
  });

  it('does not let one tenant read another tenant activity', async () => {
    const rows = await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE roster_app');
      await tx`select set_config('roster.owner_id', ${ALICE}, true)`;
      return tx`select owner_id from audit_log`;
    });
    expect(rows).toHaveLength(1);
    expect((rows as unknown as Array<{ owner_id: string }>)[0]?.owner_id).toBe(ALICE);
  });

  it('grants the app no way to rewrite history', async () => {
    // SELECT + INSERT only. An audit row the application can edit or drop is
    // not evidence of anything.
    const [priv] = await sql`
      select
        has_table_privilege('roster_app','audit_log','UPDATE') as upd,
        has_table_privilege('roster_app','audit_log','DELETE') as del`;
    expect(priv!.upd).toBe(false);
    expect(priv!.del).toBe(false);
  });
});

suite('the refresher role sweeps every tenant', () => {
  let sql: postgres.Sql;

  beforeAll(async () => {
    sql = postgres(PG_URL as string, { prepare: false, max: 2, onnotice: () => {} });
    await sql.unsafe('DELETE FROM connected_accounts WHERE owner_id = ANY($1::uuid[])', [
      [ALICE, BOB],
    ]);
    const seeds: Array<[string, string]> = [
      [ALICE, 'a'],
      [BOB, 'b'],
    ];
    for (const [owner, alias] of seeds) {
      await sql.unsafe(
        `INSERT INTO connected_accounts
           (owner_id, provider, alias, provider_account_id, scopes, kms_key_version)
         VALUES ($1,'linear',$2,$3,'{}'::text[],'local:v1')`,
        [owner, alias, `pa-${alias}`],
      );
    }
  });
  afterAll(async () => {
    await sql?.end();
  });

  it('reads across owners without any owner setting', async () => {
    // Not an oversight in the policy — it is what a scheduler is for. The
    // refresher's isolation is its grant list (no INSERT, no DELETE, cannot
    // register a client — see roles.contract.test.ts), not a row predicate.
    const rows = await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE roster_refresher');
      return tx`select owner_id from connected_accounts where owner_id = any(${sql.array([ALICE, BOB])}::uuid[])`;
    });
    expect(rows).toHaveLength(2);
  });
});

suite('the owner setting cannot outlive the transaction that set it', () => {
  let sql: postgres.Sql;

  beforeAll(async () => {
    // max: 1, and that is the entire design of this suite. The property under
    // test is about ONE backend connection being handed to the next tenant, so
    // the test must be unable to answer from a second connection: with a larger
    // pool the second transaction below could land on a fresh backend and pass
    // while proving nothing at all.
    sql = postgres(PG_URL as string, { prepare: false, max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await sql.unsafe('DELETE FROM connected_accounts WHERE owner_id = ANY($1::uuid[])', [
      [ALICE, BOB],
    ]);
    await sql.unsafe(
      `INSERT INTO connected_accounts
         (owner_id, provider, alias, provider_account_id, scopes, kms_key_version)
       VALUES ($1,'linear',$2,$3,'{}'::text[],'local:v1')`,
      [ALICE, 'alice-work', 'pa-alice-leak'],
    );
  });

  it('does not carry roster.owner_id into the next transaction on the same connection', async () => {
    // Deliberately the same statement PostgresAccountDirectory.withOwner
    // issues, third argument included. That argument is is_local: the
    // difference between a setting that ends at COMMIT and one that follows a
    // pooled connection to whoever borrows it next. Flipping it to false is a
    // one-character change that turns this migration into a cross-tenant read,
    // and until this test existed nothing here would have gone red.
    const seen = (await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE roster_app');
      await tx`select set_config('roster.owner_id', ${ALICE}, true)`;
      return tx`select alias from connected_accounts`;
    })) as unknown as Array<{ alias: string }>;
    // Sanity first, so that an empty result below means the setting was
    // cleared rather than never having applied in the first place.
    expect(seen.map((r) => r.alias)).toEqual(['alice-work']);

    // Same backend, new transaction, nothing set — the next tenant to borrow
    // the connection Alice just used. Fails closed, or Alice's rows leak.
    const next = (await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE roster_app');
      return tx`select alias from connected_accounts`;
    })) as unknown as Array<{ alias: string }>;
    expect(next).toHaveLength(0);
  });
});

/**
 * Whether the policies above are EVALUATED at all.
 *
 * Every branch here is a way for correct-looking RLS to protect nothing, and the
 * production database hit two of them at once: `postgres` both owns the tables
 * and carries BYPASSRLS, so migration 0003's policies had been inert since the
 * day they landed. Nothing said so, which is the part worth fixing — a silent
 * non-control is worse than a missing one, because the schema reads as done.
 *
 * Tested against fabricated catalog rows rather than real roles: provisioning a
 * BYPASSRLS or FORCE-RLS role means CREATE ROLE against whatever database the
 * suite is pointed at, and ROSTER_TEST_DATABASE_URL may not be a throwaway.
 */
describe('RLS posture detection', () => {
  const base: RlsCatalogRow = {
    role: 'roster_app',
    is_super: false,
    bypass: false,
    is_owner: false,
    enabled: true,
    forced: false,
    has_policy: true,
  };

  it('reports enforced for a plain, non-owning role', () => {
    expect(decidePosture(base).enforced).toBe(true);
  });

  it('reports NOT enforced for a superuser', () => {
    const p = decidePosture({ ...base, is_super: true });
    expect(p.enforced).toBe(false);
    expect(p.reason).toMatch(/superuser/);
  });

  it('reports NOT enforced for BYPASSRLS — the production case', () => {
    const p = decidePosture({ ...base, bypass: true });
    expect(p.enforced).toBe(false);
    expect(p.reason).toMatch(/BYPASSRLS/);
  });

  it('reports NOT enforced for the table owner', () => {
    const p = decidePosture({ ...base, is_owner: true });
    expect(p.enforced).toBe(false);
    expect(p.reason).toMatch(/owns/);
  });

  it('reports enforced for an owner once FORCE ROW LEVEL SECURITY is set', () => {
    expect(decidePosture({ ...base, is_owner: true, forced: true }).enforced).toBe(true);
  });

  it('reports NOT enforced when the policy itself is missing', () => {
    const p = decidePosture({ ...base, has_policy: false });
    expect(p.enforced).toBe(false);
    expect(p.reason).toMatch(/0000_init\.sql/);
  });

  it('reports NOT enforced when RLS is switched off, policy or no policy', () => {
    // The inverse of every case above: the role is fine, the policy is present
    // and pg_policies will happily list it — but DISABLE ROW LEVEL SECURITY
    // does not drop policies, so a check that asked only "does the policy
    // exist?" would call this ENFORCED and be wrong in the one direction that
    // costs a tenant their isolation.
    const p = decidePosture({ ...base, enabled: false });
    expect(p.enforced).toBe(false);
    expect(p.reason).toMatch(/switched off/);
  });

  it('never puts a credential in the startup line', () => {
    const line = describeRlsPosture(decidePosture({ ...base, bypass: true }));
    expect(line).toContain('WARNING');
    expect(line).toContain('roster_app');
    expect(line).not.toMatch(/password|postgres:\/\//i);
  });
});

suite('RLS posture against the real database', () => {
  it('reports the connected role honestly', async () => {
    const sql = postgres(PG_URL as string, { prepare: false, max: 1, onnotice: () => {} });
    const [row] = await sql`
      select
        current_user::text as role,
        r.rolsuper as is_super,
        r.rolbypassrls as bypass,
        (t.tableowner = current_user) as is_owner,
        c.relrowsecurity as enabled,
        c.relforcerowsecurity as forced,
        exists (
          select 1 from pg_policies p
          where p.schemaname='public' and p.tablename='connected_accounts'
            and p.policyname='roster_app_tenant'
        ) as has_policy
      from pg_roles r
      join pg_tables t on t.tablename='connected_accounts' and t.schemaname='public'
      join pg_namespace n on n.nspname='public'
      join pg_class c on c.relname='connected_accounts' and c.relnamespace = n.oid
      where r.rolname = current_user`;
    await sql.end();

    // The migration must have created the policy; that part is not
    // environment-dependent and a false here means 0005 did not apply.
    expect(row!.has_policy).toBe(true);

    // Likewise switched on and FORCEd, both by 0005 rather than inherited from
    // an earlier migration. Not environment-dependent either: a false here is
    // the table-owner exemption sitting open.
    expect(row!.enabled).toBe(true);
    expect(row!.forced).toBe(true);

    // Whether it is ENFORCED depends on the test role, and the suite must not
    // assume. What matters is that the answer is derived, not guessed.
    const posture = decidePosture(row as unknown as RlsCatalogRow);
    expect(typeof posture.enforced).toBe('boolean');
    if (!posture.enforced) expect(posture.reason).toBeTruthy();
  });
});

/**
 * Whether the REFRESH path can still see rows once RLS is in force.
 *
 * This is the property that made "point DATABASE_URL at roster_app" look like a
 * one-line config change when it is not. `PostgresAccountStore` never sets
 * `roster.owner_id` — sweeping every tenant is what a refresher is for — so
 * under `roster_app` its queries match nothing at all.
 *
 * Nothing raises. A claim that returns no row means "another refresh holds the
 * lease", so the caller waits for a holder that will never appear, gives up, and
 * proceeds with a token that is still stale. The failure is a silent one whose
 * only symptom is upstream 401s some time later, which is why it needs a test
 * rather than a warning.
 *
 * Uses `SET LOCAL ROLE` rather than login roles, so it needs no credentials and
 * no CREATE ROLE against whatever database the suite is pointed at.
 */
suite('the refresh sweep under each role', () => {
  let sql: postgres.Sql;

  beforeAll(async () => {
    sql = postgres(PG_URL as string, { prepare: false, max: 2, onnotice: () => {} });
    await sql.unsafe('DELETE FROM connected_accounts WHERE owner_id = ANY($1::uuid[])', [
      [ALICE, BOB],
    ]);
    for (const [owner, alias] of [
      [ALICE, 'a'],
      [BOB, 'b'],
    ] as Array<[string, string]>) {
      await sql.unsafe(
        `INSERT INTO connected_accounts
           (owner_id, provider, alias, provider_account_id, scopes, kms_key_version,
            next_refresh_due_at)
         VALUES ($1,'linear',$2,$3,'{}'::text[],'local:v1', now() - interval '1 hour')`,
        [owner, alias, `sweep-${alias}`],
      );
    }
  });
  afterAll(async () => {
    await sql?.end();
  });

  /** What claimDue does: find due accounts, for nobody in particular. */
  const dueCount = async (role: string) =>
    sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL ROLE ${role}`);
      const rows = await tx.unsafe(
        `SELECT count(*)::int AS n FROM connected_accounts
          WHERE next_refresh_due_at <= now() AND owner_id = ANY($1::uuid[])`,
        [[ALICE, BOB]],
      );
      return (rows[0] as unknown as { n: number }).n;
    });

  it('roster_refresher sees every tenant, which is what makes refresh work', async () => {
    expect(await dueCount('roster_refresher')).toBe(2);
  });

  it('roster_app sees NOTHING without an owner set — the refresh trap', async () => {
    // Not a bug in the policy: fail-closed is exactly right. It is a bug to run
    // the refresher on this connection, and this is the assertion that says so.
    expect(await dueCount('roster_app')).toBe(0);
  });

  it('and roster_app still sees its own rows WITH an owner set', async () => {
    // So the zero above is attributable to the missing owner setting rather than
    // to a broken grant or an empty table — without this, the test above would
    // pass just as well against a table nobody could read at all.
    const n = await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE roster_app');
      await tx.unsafe(`SELECT set_config('roster.owner_id', $1, true)`, [ALICE]);
      const rows = await tx.unsafe(
        `SELECT count(*)::int AS n FROM connected_accounts WHERE next_refresh_due_at <= now()`,
      );
      return (rows[0] as unknown as { n: number }).n;
    });
    expect(n).toBe(1);
  });
});

describe('refresh sweep capability detection', () => {
  const base: SweepCatalogRow = {
    role: 'roster_app',
    is_super: false,
    bypass: false,
    has_sweep_policy: false,
  };

  it('refuses a plain roster_app connection', () => {
    const s = decideSweep(base);
    expect(s.canSweep).toBe(false);
    expect(s.reason).toMatch(/roster_app/);
  });

  it('permits a role the sweep policy admits', () => {
    expect(
      decideSweep({ ...base, role: 'roster_refresher', has_sweep_policy: true }).canSweep,
    ).toBe(true);
  });

  it('permits a superuser, which is why this went unnoticed', () => {
    // The gateway connects as `postgres` today: exempt from RLS, sweeps fine,
    // and hides the problem completely until DATABASE_URL is changed.
    expect(decideSweep({ ...base, role: 'postgres', is_super: true }).canSweep).toBe(true);
  });

  it('permits BYPASSRLS', () => {
    expect(decideSweep({ ...base, bypass: true }).canSweep).toBe(true);
  });

  it('refuses rather than assumes when the catalog says nothing', () => {
    const s = decideSweep(undefined);
    expect(s.canSweep).toBe(false);
    expect(s.reason).toBeTruthy();
  });
});
/**
 * The catalog QUERY, against a real database — `decideSweep` above only tests the
 * verdict once the row exists, and the row is where the judgement actually is.
 *
 * WHY THIS IS OPT-IN. The interesting cases are all non-superuser: `postgres` is
 * exempt from RLS and answers `canSweep` true whatever the policies say, which is
 * precisely how the refresh trap stayed invisible. Reaching a non-superuser therefore means
 * CREATING one, and this file says twice that it does not do that — because
 * ROSTER_TEST_DATABASE_URL may not be a throwaway, and on Supabase, whose
 * `postgres` is not a superuser, CREATE ROLE fails outright (see the note in
 * roles.contract.test.ts).
 *
 * So the constraint stays the default and the coverage becomes available by
 * explicit assertion that this database is disposable. Three things keep the
 * blast radius at zero even then:
 *
 *   - the roles are NOLOGIN with no password, so nothing can authenticate as
 *     them; they are reached with SET LOCAL ROLE, which needs no credentials.
 *     A suite that creates login-capable roles leaves usable credentials behind
 *     if it dies before its cleanup, and this cannot.
 *   - the names carry a random suffix, so they cannot collide with a real role.
 *   - nothing is dropped pre-emptively. Only what this run created is removed,
 *     so a same-named role that already existed is never touched.
 */
const ALLOW_CREATE_ROLE = process.env.ROSTER_TEST_ALLOW_CREATE_ROLE === '1';

if (PG_URL && !ALLOW_CREATE_ROLE && process.env.CI) {
  // Mirrors the ROSTER_TEST_DATABASE_URL guard at the top of this file, and for
  // the same reason: this is the only test that catches a role-membership
  // regression in a check that REFUSES THE BOOT, and a silent skip would let it
  // disappear from CI without anyone deciding to remove it. CI's database is
  // disposable by construction, so there is no reason for the flag to be unset.
  throw new Error(
    'ROSTER_TEST_ALLOW_CREATE_ROLE is unset in CI. The sweep-capability suite ' +
      'would skip and still pass, leaving the role-membership check unverified.',
  );
}

const roleSuite = PG_URL && ALLOW_CREATE_ROLE ? describe : describe.skip;

roleSuite('checkSweepCapability against the deployed policies', () => {
  let admin: postgres.Sql;
  let handle: ReturnType<typeof createDb> | undefined;
  /** Random suffix so these can never collide with a role somebody relies on. */
  const tag = randomBytes(4).toString('hex');
  const MEMBER = `sweep_probe_member_${tag}`;
  const OUTSIDER = `sweep_probe_outsider_${tag}`;
  /** Only what this run created, so a pre-existing role is never dropped. */
  const created: string[] = [];

  /**
   * Ask the capability check what it thinks, AS that role.
   *
   * `SET LOCAL ROLE` inside a transaction rather than a connection per role:
   * `current_user` is what the query reads, and SET ROLE changes it — so the real
   * function is exercised without the role needing LOGIN or a password.
   */
  const sweepAs = async (role: string) => {
    const db = (handle as NonNullable<typeof handle>).db;
    return db.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL ROLE ${role}`));
      return checkSweepCapability(tx);
    });
  };

  beforeAll(async () => {
    admin = postgres(PG_URL as string, { prepare: false, max: 1, onnotice: () => {} });
    handle = createDb(PG_URL as string, { max: 1 });
    // MEMBER inherits roster_refresher rather than being it — the shape an
    // exact-name check gets wrong. OUTSIDER holds no membership at all.
    // NOLOGIN both: there is nothing here to log in with.
    await admin.unsafe(`CREATE ROLE ${MEMBER} NOLOGIN IN ROLE roster_refresher`);
    created.push(MEMBER);
    await admin.unsafe(`CREATE ROLE ${OUTSIDER} NOLOGIN`);
    created.push(OUTSIDER);
  });

  afterAll(async () => {
    for (const role of created) await admin?.unsafe(`DROP ROLE IF EXISTS ${role}`);
    await handle?.close();
    await admin?.end();
  });

  it('admits a role that INHERITS roster_refresher, not just one named by the policy', async () => {
    // The regression this guards: matching `p.roles @> array[current_user]`
    // refuses this role, because the policy names `roster_refresher` and
    // `current_user` is the member. Postgres applies the policy anyway — role
    // membership is how RLS resolves it — so the check would have refused the
    // boot on a deployment whose refresh works perfectly.
    const s = await sweepAs(MEMBER);
    expect(s.role).toBe(MEMBER);
    expect(s.canSweep).toBe(true);
  });

  it('still refuses a role with no membership in the sweep policy', async () => {
    // The other direction: inheritance must not become "anyone can sweep".
    const s = await sweepAs(OUTSIDER);
    expect(s.canSweep).toBe(false);
    expect(s.reason).toMatch(/connected_accounts/);
  });
});

/**
 * Pins the shape of the deployed policy. Needs no privileges beyond reading
 * `pg_policies`, so it runs wherever Postgres is available — unlike the two
 * above, which is why it is a separate suite rather than a third case there.
 */
suite('the deployed sweep policy still covers reads', () => {
  it('is a permissive USING (true) policy for ALL or SELECT', async () => {
    // `checkSweepCapability` only counts a policy whose `cmd` is ALL or SELECT,
    // because the sweep is a read. Migration 0005 creates it FOR ALL. Narrowing
    // that later (to FOR UPDATE, say) would leave refresh unable to see the rows
    // while every other test still passed — so the migration is pinned here.
    const sql2 = postgres(PG_URL as string, { prepare: false, max: 1, onnotice: () => {} });
    try {
      const rows = await sql2.unsafe(
        `SELECT cmd, permissive, qual, roles::text[] AS roles
           FROM pg_policies
          WHERE schemaname = 'public'
            AND tablename  = 'connected_accounts'
            AND policyname = 'roster_refresher_sweep'`,
      );
      expect(rows).toHaveLength(1);
      const p = rows[0] as unknown as {
        cmd: string;
        permissive: string;
        qual: string;
        roles: string[];
      };
      expect(['ALL', 'SELECT']).toContain(p.cmd);
      expect(p.permissive).toBe('PERMISSIVE');
      expect(p.qual).toBe('true');
      expect(p.roles).toContain('roster_refresher');
    } finally {
      await sql2.end();
    }
  });
});

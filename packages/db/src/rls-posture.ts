/**
 * Is row-level security actually in force for the role we connected as?
 *
 * Postgres exempts three kinds of role from RLS: superusers, roles with
 * BYPASSRLS, and the OWNER of the table (unless it is declared FORCE ROW LEVEL
 * SECURITY). For any of them the per-owner policies are parsed, stored,
 * displayed in `\d`, reported by `pg_policies` — and never evaluated.
 *
 * A fourth way exists that has nothing to do with the role: RLS switched off on
 * the table itself. `DISABLE ROW LEVEL SECURITY` does not drop policies, so the
 * catalog still lists every one of them. "The policy exists" and "the policy
 * applies" are therefore different questions, and only the second one matters.
 *
 * That combination is the reason this exists. A security control that is present
 * in the schema and inert at runtime is worse than one that is absent, because
 * every review of the schema will conclude it is handled. It is also the state
 * a fresh install is in by default: connect as `postgres`, which both owns the
 * tables and has BYPASSRLS, and every policy is present and none is evaluated.
 *
 * So the gateway asks the database at startup and says so out loud. No fallback,
 * no guess from configuration — the answer comes from `pg_roles` and `pg_tables`
 * for the role actually holding the connection.
 */

import { sql } from 'drizzle-orm';
import type { RosterDb } from './client';
import { driverErrors } from './query-errors';

export interface RlsPosture {
  /** The role the connection is authenticated as. */
  role: string;
  /** True when policies are evaluated for this role. */
  enforced: boolean;
  /** Why not, when not. Safe to log — a role name, never a credential. */
  reason?: string;
}

/** The table whose isolation matters most; the others share its policy shape. */
const TENANT_TABLE = 'connected_accounts';

/**
 * The catalog facts that decide whether policies are evaluated for this role.
 *
 * A `type`, not an `interface`: drizzle's `execute<T>` constrains T to
 * Record<string, unknown>, and only type aliases get the implicit index
 * signature that satisfies it.
 */
export type RlsCatalogRow = {
  role: string;
  is_super: boolean;
  bypass: boolean;
  is_owner: boolean;
  /** RLS switched on for the table at all. Policies outlive it being switched off. */
  enabled: boolean;
  forced: boolean;
  has_policy: boolean;
};

export async function checkRlsPosture(db: RosterDb): Promise<RlsPosture> {
  const rows = await driverErrors(
    db.execute<RlsCatalogRow>(sql`
    select
      current_user::text                                              as role,
      r.rolsuper                                                      as is_super,
      r.rolbypassrls                                                  as bypass,
      (t.tableowner = current_user)                                   as is_owner,
      c.relrowsecurity                                                as enabled,
      c.relforcerowsecurity                                           as forced,
      exists (
        select 1 from pg_policies p
        where p.schemaname = 'public' and p.tablename = ${TENANT_TABLE}
          and p.policyname = 'roster_app_tenant'
      )                                                               as has_policy
    from pg_roles r
    join pg_tables t on t.tablename = ${TENANT_TABLE} and t.schemaname = 'public'
    -- pg_class is keyed by (relname, relnamespace), not relname alone. Without
    -- the namespace this joins every same-named table in every schema and the
    -- row picked below is whichever one came back first.
    join pg_namespace n on n.nspname = 'public'
    join pg_class c on c.relname = ${TENANT_TABLE} and c.relnamespace = n.oid
    where r.rolname = current_user
  `),
  );

  return decidePosture([...rows][0]);
}

/** What the catalog row means. Split out so every branch is testable without a
 * database — several of them need role shapes (BYPASSRLS, FORCE RLS) that are
 * awkward to provision and would mean creating login roles in whatever database
 * the suite is pointed at. */
export function decidePosture(row: RlsCatalogRow | undefined): RlsPosture {
  if (!row) {
    // The query joins on the table, so no row means it is not there: the schema
    // has not been applied to this database.
    return {
      role: 'unknown',
      enforced: false,
      reason: `table ${TENANT_TABLE} was not found (run "roster migrate" first)`,
    };
  }

  // Asked before the policy, because a policy on a table with RLS switched off
  // still shows up in pg_policies. Checking only `has_policy` would report
  // ENFORCED for a table nobody is filtering — the precise failure this module
  // exists to catch, arrived at from the other direction.
  if (!row.enabled) {
    return {
      role: row.role,
      enforced: false,
      reason: `row-level security is switched off on ${TENANT_TABLE}`,
    };
  }
  if (!row.has_policy) {
    return {
      role: row.role,
      enforced: false,
      reason: 'the per-tenant policy is missing (the schema in 0000_init.sql has not been applied)',
    };
  }
  if (row.is_super) {
    return { role: row.role, enforced: false, reason: 'the role is a superuser' };
  }
  if (row.bypass) {
    return { role: row.role, enforced: false, reason: 'the role has BYPASSRLS' };
  }
  // Ownership is only an exemption while the table is not FORCEd.
  if (row.is_owner && !row.forced) {
    return {
      role: row.role,
      enforced: false,
      reason: `the role owns ${TENANT_TABLE} (owners are exempt unless FORCE ROW LEVEL SECURITY is set)`,
    };
  }
  return { role: row.role, enforced: true };
}

/**
 * Can the connection used for REFRESH read across tenants?
 *
 * A different question from `checkRlsPosture`, and the one that decides whether
 * token refresh works at all. `PostgresAccountStore` is owner-agnostic on
 * purpose — sweeping every tenant is what a refresher is for — so it never sets
 * `roster.owner_id`. Under `roster_app` the policy predicate is therefore NULL
 * and NOTHING matches.
 *
 * That failure is silent in the worst way. `claimOne` returning no row is not an
 * error, it means "another refresh holds the lease", so the caller waits for a
 * holder that does not exist, gives up, and proceeds with a token that is still
 * stale. No permission error is raised, because no permission was violated —
 * the rows simply were not visible. Measured against Postgres 16: as
 * `roster_app` with no owner set, a due-account sweep returns 0 rows on a table
 * holding one.
 *
 * So the refresh connection must be a role the sweep policy admits
 * (`roster_refresher`, via `roster_refresher_sweep`) or one exempt from RLS
 * altogether — which is why this went unnoticed while everything connected as
 * `postgres`.
 */
export type SweepCatalogRow = {
  role: string;
  is_super: boolean;
  bypass: boolean;
  /** A permissive `USING (true)` policy on the tenant table admitting this role. */
  has_sweep_policy: boolean;
};

export interface SweepCapability {
  role: string;
  /** True when this role can see other tenants' rows with no owner set. */
  canSweep: boolean;
  reason?: string;
}

/**
 * A pool or a transaction — anything that can run one statement.
 *
 * Widened from `RosterDb` so this can be called INSIDE a transaction, which is
 * what lets the tests reach a role via `SET LOCAL ROLE` instead of opening a
 * connection as it. That matters more than it looks: connecting as a role means
 * the role needs LOGIN and a password, and a test suite that creates
 * login-capable roles leaves usable credentials behind on any database it did
 * not expect to be disposable.
 */
export type SweepQueryable = Pick<RosterDb, 'execute'>;

export async function checkSweepCapability(db: SweepQueryable): Promise<SweepCapability> {
  const rows = await driverErrors(
    db.execute<SweepCatalogRow>(sql`
    select
      current_user::text as role,
      r.rolsuper         as is_super,
      r.rolbypassrls     as bypass,
      exists (
        select 1 from pg_policies p
        where p.schemaname = 'public'
          and p.tablename  = ${TENANT_TABLE}
          and p.permissive = 'PERMISSIVE'
          -- The sweep is a SELECT, so only a policy covering reads admits it.
          -- Without this an UPDATE-only USING (true) policy would report the
          -- sweep as permitted while the read still matched nothing — a false
          -- pass, which is the one direction this check must never fail in.
          and p.cmd in ('ALL', 'SELECT')
          -- USING (true) is what makes a policy a sweep rather than a filter.
          -- Any other qual is a predicate this role would still be measured
          -- against, and an owner-agnostic query would fail it.
          and p.qual = 'true'
          -- Membership, not name equality. Postgres applies a policy to any role
          -- holding membership in the one it names, so a deployment connecting as
          -- a role that INHERITS roster_refresher sweeps fine — and an exact-name
          -- match would refuse the boot on a configuration that works.
          -- PUBLIC stays a separate branch: it is not a real role, and passing it
          -- to pg_has_role raises rather than returning false.
          and (
            p.roles @> array['public']::name[]
            or exists (
              select 1 from unnest(p.roles) as policy_role
              where policy_role <> 'public'
                and pg_has_role(current_user, policy_role, 'USAGE')
            )
          )
      ) as has_sweep_policy
    from pg_roles r
    where r.rolname = current_user
  `),
  );
  return decideSweep([...rows][0]);
}

export function decideSweep(row: SweepCatalogRow | undefined): SweepCapability {
  if (!row) {
    return { role: 'unknown', canSweep: false, reason: 'could not read role privileges' };
  }
  // Exemption first: an exempt role sweeps whatever the policies say, which is
  // exactly why this was invisible while the gateway connected as `postgres`.
  if (row.is_super) return { role: row.role, canSweep: true };
  if (row.bypass) return { role: row.role, canSweep: true };
  if (row.has_sweep_policy) return { role: row.role, canSweep: true };
  return {
    role: row.role,
    canSweep: false,
    reason:
      `no policy on ${TENANT_TABLE} admits "${row.role}" without a tenant setting, ` +
      `and the role is not exempt from RLS`,
  };
}

/** A startup line describing the posture. Never contains a credential. */
export function describeRlsPosture(p: RlsPosture): string {
  if (p.enforced) {
    return `Tenant isolation: Postgres RLS ENFORCED for role "${p.role}".`;
  }
  return (
    `WARNING: Postgres RLS is NOT enforced — ${p.reason}. Connected as "${p.role}". ` +
    `Tenant separation currently rests entirely on application WHERE clauses. ` +
    `Point DATABASE_URL at the roster_app role to activate it (see docs/configuration.md, "Database roles").`
  );
}

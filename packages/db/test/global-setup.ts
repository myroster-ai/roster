/**
 * Apply the migrations ONCE per test run, before any test file opens.
 *
 * WHAT THIS FIXES. Every Postgres contract suite used to call `applyMigrations`
 * in its own `beforeAll`. Vitest runs test files in parallel, so one file's DDL
 * ran while another file's tests were mid-transaction against the same tables —
 * and roughly one run in four died with `deadlock detected`, in a different
 * suite each time.
 *
 * It was never test isolation. It is a LOCK ORDER INVERSION, and the server log
 * names both sides:
 *
 *   migration 0005   creates `audit_log`, then runs
 *                    `ALTER TABLE connected_accounts ENABLE ROW LEVEL SECURITY`
 *                    -> holds audit_log, wants connected_accounts
 *
 *   the application  inserts a connected account, then writes its audit row in
 *                    the SAME transaction (deliberately — an audit entry that
 *                    can fail independently of the thing it audits is a log with
 *                    holes exactly where something went wrong)
 *                    -> holds connected_accounts, wants audit_log
 *
 * Opposite orders, so whichever pair meets in the middle deadlocks. postgres.js
 * sends a whole migration file as one simple query, which Postgres wraps in an
 * implicit transaction, so 0005 holds every lock it takes until the file ends.
 *
 * Running the migrations here removes the concurrency rather than papering over
 * it: nothing else is connected yet, so there is no second party to deadlock
 * with. It is also what production does — migrate at deploy, not continuously.
 *
 * WHAT IT DELIBERATELY DOES NOT FIX. The same inversion exists between a
 * migration and LIVE TRAFFIC. Applying 0005 to a running gateway can deadlock
 * against any request that connects or disconnects an account, and 0005 has not
 * been applied to production yet. That is a deployment concern with a different
 * fix (take the table locks up front in the application's order, under a
 * `lock_timeout` so a deploy fails fast instead of stalling requests), and it is
 * left for its own change rather than smuggled in behind a test fix.
 */

import { createRequire } from 'node:module';
import { applyMigrations } from './migrate';

/**
 * Only what this file uses, mirroring `migrate.ts` — which types its driver
 * loosely on purpose so it pulls in no driver types. Reaching into the real
 * module's namespace for a type is not possible here anyway: it is loaded
 * through `createRequire`, so TypeScript has no import binding to name.
 */
interface PostgresFactory {
  (
    url: string,
    opts: Record<string, unknown>,
  ): {
    unsafe(query: string, params?: unknown[]): Promise<unknown>;
    end(): Promise<void>;
  };
}

export async function setup(): Promise<void> {
  const url = process.env.ROSTER_TEST_DATABASE_URL;
  // No database configured means every Postgres suite skips itself, and there is
  // nothing to migrate. The suites keep their own CI guard, which fails the run
  // when this is unset in CI — a skipped tenant-isolation suite still reports
  // green, for a boundary nobody checked.
  if (!url) return;

  // Resolved through Node rather than by a bare `import postgres from
  // 'postgres'`, which does not work here and fails in the worst possible way.
  //
  // A globalSetup module is loaded outside the pipeline that resolves test
  // files, and `postgres` is a dependency of packages/db rather than of the
  // root, so the bare specifier cannot be resolved. Vitest then reports
  // `Test Files no tests` and exits 0 — a run that executed nothing at all,
  // reported as a run that passed. That false green was briefly load-bearing
  // while this fix was being verified, which is the whole reason the comment is
  // this long: the failure mode is silent, and it is silent in the direction of
  // looking fine.
  //
  // `createRequire` sidesteps the bundler's resolution entirely and reads from
  // this file's own location, where pnpm has put the package.
  const require = createRequire(import.meta.url);
  const postgres = require('postgres') as PostgresFactory;

  const sql = postgres(url, { prepare: false, max: 1, onnotice: () => {} });
  try {
    await applyMigrations(sql);

    // Applied a SECOND time, on purpose, and this is the re-runnability check.
    //
    // Migration 0005 claims in its own comments to be safe to re-run, and that
    // claim used to be exercised only by accident — every suite re-applied the
    // migrations, so a regression would have surfaced somewhere. Removing that
    // accident would have silently removed the coverage with it.
    //
    // It belongs here rather than in a test file because it is the one place
    // guaranteed to have no concurrent writers: the inversion described above is
    // still real, so a re-application racing another file's transactions would
    // simply reintroduce the flake this change exists to remove.
    //
    // No assertion is needed — a migration that is not re-runnable throws, and
    // throwing here fails the whole run before a single test claims to pass.
    await applyMigrations(sql);
  } finally {
    await sql.end();
  }
}

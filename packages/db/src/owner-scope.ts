/**
 * One owner's transaction: the per-tenant row-level security policies
 * (0000_init.sql, 0003_approver_passkeys.sql) admit only rows whose `owner_id`
 * matches the `roster.owner_id` setting, and this is where it is set.
 */

import { sql } from 'drizzle-orm';
import type { RosterDb } from './client';
import { driverErrors } from './query-errors';

/** A transaction handle, as drizzle hands it to a `db.transaction` callback. */
export type Tx = Parameters<Parameters<RosterDb['transaction']>[0]>[0];

/**
 * Run `fn` in a transaction that has `roster.owner_id` set, so the RLS policy
 * can see whose request this is.
 *
 * `set_config(..., true)` rather than `SET LOCAL` for one reason that matters:
 * SET LOCAL takes a literal, not a bind parameter, so the owner id would have
 * to be interpolated into SQL text. `set_config` is an ordinary function call
 * and takes it as a parameter, which keeps a value that arrives from a token
 * out of the statement string entirely.
 *
 * The `true` is the is_local flag — the difference between a setting that ends
 * with this transaction and one that quietly follows a pooled connection to
 * the next tenant.
 *
 * Every statement run in here is covered by this one `driverErrors`. See
 * query-errors.ts for what it keeps out.
 */
export function inOwnerScope<T>(
  db: RosterDb,
  ownerId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return driverErrors(
    db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('roster.owner_id', ${ownerId}, true)`);
      return fn(tx);
    }),
  );
}

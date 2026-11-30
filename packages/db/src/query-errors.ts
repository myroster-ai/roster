/**
 * Keeping statements and row values out of error messages.
 *
 * drizzle wraps every error the driver raises in a `DrizzleQueryError`, and
 * that error's message is the SQL statement followed by the values bound to
 * it. Here those values are account names, email addresses, owner ids and
 * encrypted tokens. An error message is exactly the thing that ends up in a log
 * line, and for a failed tool call it is handed back to the assistant, so a
 * database hiccup would put a row's contents in both.
 *
 * The driver's own error is the wrapper's `cause`: a Postgres message and a
 * SQLSTATE, no statement and no values. It is also what the callers in this
 * package already understand (see `asUniqueViolation`). So every query in this
 * package is awaited through `driverErrors`, and the driver's error is the only
 * one that leaves it.
 *
 * Redaction further out would not have caught this: an email address or a
 * ciphertext is not shaped like a credential.
 */

import { DrizzleQueryError } from 'drizzle-orm/errors';

/** The error underneath drizzle's wrapper, or `err` itself if it is not one. */
export function toDriverError(err: unknown): unknown {
  let current = err;
  while (current instanceof DrizzleQueryError) {
    // A wrapper with nothing inside it should not happen. If it does, losing
    // the detail is better than passing on the one message we must not.
    current = current.cause ?? new Error('database query failed');
  }
  return current;
}

/**
 * Await a query and let only the driver's error out.
 *
 * Takes the query itself rather than a callback: a drizzle builder does nothing
 * until it is awaited, so it runs in here either way.
 */
export async function driverErrors<T>(query: PromiseLike<T>): Promise<T> {
  try {
    return await query;
  } catch (err) {
    throw toDriverError(err);
  }
}

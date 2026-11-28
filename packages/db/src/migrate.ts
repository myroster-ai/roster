/**
 * Create or update the Roster schema, and let the two service roles log in.
 *
 * This is what `roster migrate` runs. It is kept apart from the rest of the
 * package because it is the only code here that needs the database OWNER's
 * connection: everything else runs as a least-privilege service role.
 *
 * Both functions need ONE connection held for their whole duration (the
 * advisory lock below is session-scoped), so callers must not hand them a pool
 * that could spread statements across sessions. `openAdminConnection` in
 * client.ts returns the right thing.
 *
 * This file imports no database driver, on purpose: the test run's global
 * setup loads it from a context where the driver cannot be resolved by a bare
 * import, and fails silently when it tries (see test/global-setup.ts).
 */

import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** The one driver method this module uses. Loose on purpose, so a test can fake it. */
export interface SchemaConnection {
  unsafe(query: string, params?: unknown[]): Promise<unknown>;
}

/** Arbitrary, but shared by every process that applies the schema. */
const SCHEMA_LOCK_ID = 8_766_001;

/**
 * Apply every `.sql` file in `dir`, in filename order. Returns the filenames.
 *
 * ATOMIC PER FILE. Each file is sent as one simple query, which Postgres runs
 * as a single implicit transaction: a failure anywhere in a file leaves none of
 * that file applied.
 *
 * SAFE TO RUN TWICE, AND AT THE SAME TIME. The files are written to be
 * re-applied over a schema that already has them. That is not the same as
 * concurrency-safe: `CREATE INDEX IF NOT EXISTS` checks and creates in two
 * steps, so two runs can both see the index missing and both try to create it.
 * A session-scoped advisory lock serialises whole runs instead. Two replicas
 * starting together, each running the schema step first, is exactly the case.
 *
 * Session-scoped rather than `pg_advisory_xact_lock`, and the difference is the
 * whole point: the lock statement is its own transaction, so a
 * transaction-scoped lock would be released the instant it was taken, before a
 * single file ran, and would serialise nothing while looking as if it did.
 * The price is releasing it explicitly, hence the `finally`. It is also
 * released when the connection closes, so a crash cannot strand it.
 */
export async function applySchema(admin: SchemaConnection, dir: string): Promise<string[]> {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  if (files.length === 0) throw new Error(`No schema files found in ${dir}`);

  await admin.unsafe('SELECT pg_advisory_lock($1)', [SCHEMA_LOCK_ID]);
  try {
    for (const file of files) {
      await admin.unsafe(readFileSync(resolve(dir, file), 'utf8'));
    }
  } finally {
    await admin.unsafe('SELECT pg_advisory_unlock($1)', [SCHEMA_LOCK_ID]);
  }
  return files;
}

/** The roles the schema creates. Fixed: a role name is never taken from input. */
export const SERVICE_ROLES = ['roster_app', 'roster_refresher'] as const;
export type ServiceRole = (typeof SERVICE_ROLES)[number];

/**
 * What a service-role password may contain: printable ASCII with no spaces and
 * nothing that needs escaping inside a connection URL.
 *
 * Two reasons, both about failing here rather than later. The password also
 * goes into `DATABASE_URL`, where `@`, `/`, `:`, `#`, `?` and `%` change what
 * the URL means. And Postgres normalises non-ASCII passwords (SASLprep) before
 * checking them, which this module does not reproduce, so a password outside
 * ASCII could be stored in a form the server then refuses at login.
 * `openssl rand -hex 32` satisfies this and is what the docs suggest.
 */
const PASSWORD_SHAPE = /^[A-Za-z0-9._~-]{16,256}$/;

export function isValidServiceRolePassword(password: string): boolean {
  return PASSWORD_SHAPE.test(password);
}

/**
 * The SCRAM-SHA-256 verifier Postgres stores for a password (RFC 5803 form).
 *
 * Computed HERE so the password itself is never sent to the server. `ALTER ROLE
 * ... PASSWORD 'plaintext'` puts the plaintext in the statement, where it can
 * reach the server log, `pg_stat_activity` and any statement-level audit
 * extension. Postgres accepts a ready-made verifier in the same position and
 * stores it untouched, which is also what `psql`'s `\password` does.
 */
export function scramSha256Verifier(password: string, salt = randomBytes(16)): string {
  const iterations = 4096;
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return (
    `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}` +
    `$${storedKey.toString('base64')}:${serverKey.toString('base64')}`
  );
}

/** Everything a verifier can contain. None of it can end a SQL string literal. */
const VERIFIER_SHAPE = /^SCRAM-SHA-256\$\d+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/;

/**
 * Let a service role log in with `password`.
 *
 * The schema creates both roles NOLOGIN with no password, so until this runs
 * nothing can connect as them. Running it again with a new password is how a
 * password is rotated.
 *
 * `ALTER ROLE` is a utility statement and takes no bind parameters, so the role
 * and the verifier are written into the statement. Both are checked first: the
 * role against the fixed list above, the verifier against its own alphabet.
 */
export async function setServiceRolePassword(
  admin: SchemaConnection,
  role: ServiceRole,
  password: string,
): Promise<void> {
  if (!SERVICE_ROLES.includes(role)) {
    throw new Error(`Not a Roster service role: ${String(role)}`);
  }
  if (!isValidServiceRolePassword(password)) {
    throw new Error(
      `The password for ${role} must be 16 to 256 characters from A-Z, a-z, 0-9 and . _ ~ - ` +
        '(it is also used inside a connection URL). Generate one with `openssl rand -hex 32`.',
    );
  }
  const verifier = scramSha256Verifier(password);
  if (!VERIFIER_SHAPE.test(verifier)) {
    throw new Error('Refusing to set a role password: the computed verifier is malformed.');
  }
  await admin.unsafe(`ALTER ROLE ${role} WITH LOGIN PASSWORD '${verifier}'`);
}

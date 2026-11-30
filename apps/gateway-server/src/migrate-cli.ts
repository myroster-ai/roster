/**
 * `roster migrate` — create or update the database schema.
 *
 * Run it as the database OWNER, before the gateway starts and again after each
 * upgrade. It is safe to run repeatedly and safe to run from two places at
 * once (see applySchema in @roster/db).
 *
 * It does two things:
 *
 *  1. Applies the schema.
 *  2. Lets the two service roles log in, when given a password for them. The
 *     schema creates `roster_app` and `roster_refresher` with no way to log in;
 *     the gateway connecting as them is what puts per-owner row-level security
 *     in force, so a default install should end up there without anyone
 *     writing SQL by hand.
 *
 * The owner's connection is used here and nowhere else. The gateway itself
 * should never be given it.
 */

import {
  SERVICE_ROLES,
  applySchema,
  isValidServiceRolePassword,
  openAdminConnection,
  setServiceRolePassword,
  type AdminConnection,
  type ServiceRole,
} from '@roster/db';
import type { Env } from './deps.js';

const PASSWORD_VARIABLE: Record<ServiceRole, string> = {
  roster_app: 'ROSTER_APP_DB_PASSWORD',
  roster_refresher: 'ROSTER_REFRESHER_DB_PASSWORD',
};

export interface MigrateOptions {
  env: Env;
  /** Directory holding the schema files. */
  schemaDir: string;
  /** One line of progress. Never given a password or a connection string. */
  log: (line: string) => void;
  /** One line saying why nothing was done. Same promise as `log`. */
  fail: (line: string) => void;
  /** Test seam. Defaults to a real single-session connection. */
  connect?: (connectionString: string) => AdminConnection;
}

function trimmed(env: Env, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

/**
 * Returns the process exit code: 0 on success, 2 for a configuration mistake
 * caught before anything was changed. A database error is thrown, not returned,
 * so the caller reports it through the same redacting path as every other
 * failure.
 */
export async function runMigrate(opts: MigrateOptions): Promise<number> {
  const { env, log, fail } = opts;

  // The owner's URL has its own variable so one environment can describe a
  // whole install: DATABASE_URL for the gateway (a service role) and this for
  // the schema step. Falling back to DATABASE_URL keeps the simple case simple.
  const url = trimmed(env, 'ROSTER_MIGRATE_DATABASE_URL') ?? trimmed(env, 'DATABASE_URL');
  if (!url) {
    fail(
      'No database to migrate: set ROSTER_MIGRATE_DATABASE_URL (or DATABASE_URL) to a ' +
        'connection for the database owner.',
    );
    return 2;
  }

  // Checked BEFORE connecting, so a bad password is refused while nothing has
  // been changed yet, rather than after the schema is in and one role is not.
  const passwords = new Map<ServiceRole, string>();
  for (const role of SERVICE_ROLES) {
    const variable = PASSWORD_VARIABLE[role];
    const password = trimmed(env, variable);
    if (password === undefined) continue;
    if (!isValidServiceRolePassword(password)) {
      fail(
        `${variable} must be 16 to 256 characters from A-Z, a-z, 0-9 and . _ ~ - ` +
          '(it is also used inside a connection URL). Generate one with `openssl rand -hex 32`.',
      );
      return 2;
    }
    passwords.set(role, password);
  }

  const admin = (opts.connect ?? openAdminConnection)(url);
  try {
    const files = await applySchema(admin, opts.schemaDir);
    log(`Schema: up to date (${files.join(', ')}).`);

    for (const role of SERVICE_ROLES) {
      const password = passwords.get(role);
      if (password === undefined) {
        log(`Role ${role}: left as it is (${PASSWORD_VARIABLE[role]} is not set).`);
        continue;
      }
      await setServiceRolePassword(admin, role, password);
      log(`Role ${role}: can log in with the password from ${PASSWORD_VARIABLE[role]}.`);
    }
  } finally {
    await admin.end();
  }
  return 0;
}

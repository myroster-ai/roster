/**
 * Apply the schema for a test run.
 *
 * One caller per run: `global-setup.ts`, before any test file opens a
 * connection. Contract suites used to apply it themselves in `beforeAll`, which
 * meant DDL running while other parallel files held row locks, and roughly one
 * run in four deadlocked. See `global-setup.ts` for the cycle.
 *
 * The work itself is `applySchema` in src/migrate.ts, the same code
 * `roster migrate` runs, so the tests exercise the real thing.
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applySchema, type SchemaConnection } from '../src/migrate';

export const SCHEMA_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../drizzle');

export async function applyMigrations(admin: SchemaConnection): Promise<void> {
  await applySchema(admin, SCHEMA_DIR);
}

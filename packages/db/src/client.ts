/**
 * Postgres connection for Roster.
 *
 * Deliberately driver-level (postgres.js + drizzle): Roster owns this schema
 * and speaks plain SQL to it, so it runs against any Postgres and needs no
 * vendor client.
 */

import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

export type RosterDb = ReturnType<typeof drizzle<typeof schema>>;

export interface DbHandle {
  db: RosterDb;
  /** Close the pool. Tests must call this or vitest hangs on open handles. */
  close: () => Promise<void>;
}

export interface CreateDbOptions {
  /** Max pooled connections. Small by default — the edge is stateless. */
  max?: number;
  /** Seconds an idle connection is kept. */
  idleTimeout?: number;
  /**
   * Prepared statements. OFF by default.
   *
   * Roster runs as a stateless edge, which in production means sitting behind a
   * transaction-mode pooler — Supabase/Supavisor on 6543, PgBouncer, RDS Proxy.
   * Those multiplex one server connection across clients, so a prepared
   * statement created on one request is gone by the next and postgres.js fails
   * with `prepared statement "s1" does not exist` — an error that reads like
   * corruption and isn't. Roster's queries are small and few, so the lost
   * micro-optimisation costs nothing next to failing in the deployment shape we
   * are actually heading for.
   *
   * Set true only for a known direct (non-pooled) connection.
   */
  prepare?: boolean;
}

export function createDb(connectionString: string, opts: CreateDbOptions = {}): DbHandle {
  const sql = postgres(connectionString, {
    max: opts.max ?? 5,
    idle_timeout: opts.idleTimeout ?? 20,
    prepare: opts.prepare ?? false,
    // Roster stores ciphertext as text and needs exact bytes back; leaving
    // transforms off keeps values byte-identical through the round trip.
    transform: undefined,
    onnotice: () => {},
  });
  return {
    db: drizzle(sql, { schema }),
    close: () => sql.end({ timeout: 5 }),
  };
}

/** The database owner's connection, for a schema run. See migrate.ts. */
export interface AdminConnection {
  unsafe(query: string, params?: unknown[]): Promise<unknown>;
  end(): Promise<void>;
}

/**
 * Open the owner's connection for a schema run: exactly ONE session, because
 * the advisory lock that serialises schema runs is session-scoped.
 *
 * `prepare: false` for the same reason as the pool above. A schema run through
 * a transaction-mode pooler is still a bad idea, since the lock would not hold
 * across statements, so point this at the database directly.
 */
export function openAdminConnection(connectionString: string): AdminConnection {
  return postgres(connectionString, { max: 1, prepare: false, onnotice: () => {} });
}

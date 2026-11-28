/**
 * Persistence for the clients Roster registers for itself.
 *
 * Registration is per deployment, never per user: one Roster instance is one
 * OAuth client with one callback URL, and every user consents against it. Which
 * is exactly why it must be persisted — registering on each boot would leave a
 * trail of orphan clients on the provider that nothing can clean up (the spike
 * already left one on Linear).
 *
 * Public clients are the norm here, so `enc_client_secret` is usually null.
 * When a provider does issue a secret it is stored envelope-encrypted, the same
 * as any other credential; this module never sees plaintext.
 */

import { and, eq } from 'drizzle-orm';
import { oauthClients } from './schema';
import type { RosterDb } from './client';
import { driverErrors } from './query-errors';

export interface StoredOAuthClient {
  provider: string;
  issuer: string;
  clientId: string;
  /** Opaque JSON of a vault EncPayload, or null for a public client. */
  encClientSecret: string | null;
  kmsKeyVersion: string | null;
  redirectUri: string;
  scopes: string[];
}

export interface OAuthClientStore {
  find(provider: string, redirectUri: string): Promise<StoredOAuthClient | undefined>;
  /**
   * Any registration for this provider at this issuer, whatever callback URL it
   * was registered with.
   *
   * For AUTHORIZATION the redirect URI is part of the identity of a client and
   * `find` is right. For REFRESH and REVOCATION it is not: RFC 6749 §6 sends
   * only `grant_type`, `refresh_token` and `scope`, and RFC 7009 sends the token
   * and `client_id`. Neither carries a redirect URI, so keying their client
   * lookup on one asks a question the protocol never asks.
   *
   * That distinction is not academic. Roster's first three production accounts
   * were connected from a LOCAL gateway sharing the deployed database, so the
   * only stored registration had a `127.0.0.1:3333` callback. The deployed
   * server computed its own public callback, matched nothing, and reported
   * `invalid_client` — which classifies as terminal, so a perfectly refreshable
   * account was marked `needs_reauth` instead.
   *
   * Returns the OLDEST registration when several exist, since that is the one
   * long-lived tokens were most likely issued against. Recording the issuing
   * `client_id` per account would remove the guess entirely; until then this is
   * the closest honest answer.
   */
  findForIssuer(provider: string, issuer: string): Promise<StoredOAuthClient | undefined>;
  save(client: StoredOAuthClient): Promise<StoredOAuthClient>;
}

type ClientRow = typeof oauthClients.$inferSelect;

function toClient(row: ClientRow): StoredOAuthClient {
  return {
    provider: row.provider,
    issuer: row.issuer,
    clientId: row.clientId,
    encClientSecret: row.encClientSecret,
    kmsKeyVersion: row.kmsKeyVersion,
    redirectUri: row.redirectUri,
    scopes: row.scopes,
  };
}

export class PostgresOAuthClientStore implements OAuthClientStore {
  constructor(private readonly db: RosterDb) {}

  async find(provider: string, redirectUri: string): Promise<StoredOAuthClient | undefined> {
    const rows = await driverErrors(
      this.db
        .select()
        .from(oauthClients)
        .where(and(eq(oauthClients.provider, provider), eq(oauthClients.redirectUri, redirectUri)))
        .limit(1),
    );
    return rows[0] ? toClient(rows[0]) : undefined;
  }

  async findForIssuer(provider: string, issuer: string): Promise<StoredOAuthClient | undefined> {
    const rows = await driverErrors(
      this.db
        .select()
        .from(oauthClients)
        .where(and(eq(oauthClients.provider, provider), eq(oauthClients.issuer, issuer)))
        .orderBy(oauthClients.createdAt)
        .limit(1),
    );
    return rows[0] ? toClient(rows[0]) : undefined;
  }

  async save(client: StoredOAuthClient): Promise<StoredOAuthClient> {
    // Upsert on the natural key: two workers booting at once must converge on
    // one registration rather than racing to insert duplicates.
    await driverErrors(
      this.db
        .insert(oauthClients)
        .values({
          provider: client.provider,
          issuer: client.issuer,
          clientId: client.clientId,
          encClientSecret: client.encClientSecret,
          kmsKeyVersion: client.kmsKeyVersion,
          redirectUri: client.redirectUri,
          scopes: client.scopes,
        })
        .onConflictDoNothing({
          target: [oauthClients.provider, oauthClients.redirectUri],
        }),
    );

    // Re-read rather than trusting the insert: on conflict the winner is
    // whichever registration landed first, and that is the one to use.
    const stored = await this.find(client.provider, client.redirectUri);
    if (!stored) throw new Error(`Failed to persist OAuth client for "${client.provider}"`);
    return stored;
  }
}

/** In-memory store for dev and tests. Same contract, no persistence. */
export class InMemoryOAuthClientStore implements OAuthClientStore {
  private readonly rows = new Map<string, StoredOAuthClient>();
  private key(provider: string, redirectUri: string) {
    return `${provider}::${redirectUri}`;
  }
  async find(provider: string, redirectUri: string): Promise<StoredOAuthClient | undefined> {
    return this.rows.get(this.key(provider, redirectUri));
  }
  async findForIssuer(provider: string, issuer: string): Promise<StoredOAuthClient | undefined> {
    // Insertion order stands in for created_at; Map preserves it.
    for (const c of this.rows.values()) {
      if (c.provider === provider && c.issuer === issuer) return c;
    }
    return undefined;
  }
  async save(client: StoredOAuthClient): Promise<StoredOAuthClient> {
    const k = this.key(client.provider, client.redirectUri);
    const existing = this.rows.get(k);
    if (existing) return existing; // first registration wins, as in Postgres
    this.rows.set(k, client);
    return client;
  }
}

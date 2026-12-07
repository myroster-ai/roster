/**
 * Roster's hardened schema. Multi-tenant: every account row is scoped
 * to owner_id, unique per (owner, provider, alias), with lease/version columns
 * for the single-flight refresher and soft-delete-aware uniqueness.
 *
 * Envelope-encrypted material is stored as text (JSON of the vault EncPayload);
 * it is NEVER plaintext.
 */

import { sql } from 'drizzle-orm';
import {
  pgTable,
  uuid,
  text,
  timestamp,
  integer,
  bigint,
  jsonb,
  uniqueIndex,
  index,
  check,
} from 'drizzle-orm/pg-core';

export const connectedAccounts = pgTable(
  'connected_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id').notNull(),
    provider: text('provider').notNull(),
    alias: text('alias').notNull(),
    providerAccountId: text('provider_account_id').notNull(),
    accountEmail: text('account_email'),
    scopes: text('scopes').array().notNull().default([]),
    profile: text('profile'),

    // envelope-encrypted secrets (JSON of vault EncPayload) — never plaintext
    encRefreshToken: text('enc_refresh_token'),
    encAccessToken: text('enc_access_token'),
    kmsKeyVersion: text('kms_key_version').notNull(),

    tokenVersion: integer('token_version').notNull().default(1),
    tokenExpiresAt: timestamp('token_expires_at', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    nextRefreshDueAt: timestamp('next_refresh_due_at', { withTimezone: true }),
    lastRefreshedAt: timestamp('last_refreshed_at', { withTimezone: true }),
    lastRefreshError: text('last_refresh_error'),

    refreshLeaseUntil: timestamp('refresh_lease_until', { withTimezone: true }),
    refreshLeaseOwner: text('refresh_lease_owner'),

    status: text('status').notNull().default('active'),
    // 'ask', 'read-only' or 'trusted' (0001 and 0002 migrations). See WriteMode in core-domain.
    writeMode: text('write_mode').notNull().default('ask'),

    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  // The `.where(...)` predicates are NOT optional decoration: 0000_init.sql
  // declares every one of these as a PARTIAL index over `deleted_at IS NULL`.
  // Without them this file and the migration disagree, and regenerating the
  // migration from this schema would silently drop soft-delete-aware
  // uniqueness — a disconnected alias could then never be reconnected.
  // The check mirrors 0002_account_write_mode_trusted.sql for the same reason.
  (t) => ({
    writeModeCk: check(
      'connected_accounts_write_mode_ck',
      sql`${t.writeMode} in ('ask','read-only','trusted')`,
    ),
    ownerProviderAlias: uniqueIndex('connected_accounts_owner_provider_alias_uq')
      .on(t.ownerId, t.provider, t.alias)
      .where(sql`${t.deletedAt} is null`),
    ownerProviderAcct: uniqueIndex('connected_accounts_owner_provider_acct_uq')
      .on(t.ownerId, t.provider, t.providerAccountId)
      .where(sql`${t.deletedAt} is null`),
    ownerIdx: index('connected_accounts_owner_idx')
      .on(t.ownerId)
      .where(sql`${t.deletedAt} is null`),
    dueIdx: index('connected_accounts_due_idx')
      .on(t.nextRefreshDueAt)
      .where(sql`${t.status} in ('active','expiring') and ${t.deletedAt} is null`),
  }),
);

/**
 * Clients Roster registered for itself against a provider (RFC 7591), so a
 * restart reuses the registration instead of creating a new client every boot.
 * Keyed by (provider, redirect_uri) because the redirect is part of what was
 * registered — a different callback is a different client, not a conflict.
 */
export const oauthClients = pgTable(
  'oauth_clients',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: text('provider').notNull(),
    issuer: text('issuer').notNull(),
    clientId: text('client_id').notNull(),
    // Normally null: dynamic registration issues PUBLIC clients that use PKCE.
    encClientSecret: text('enc_client_secret'),
    kmsKeyVersion: text('kms_key_version'),
    redirectUri: text('redirect_uri').notNull(),
    scopes: text('scopes').array().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    providerRedirect: uniqueIndex('oauth_clients_provider_redirect_uq').on(
      t.provider,
      t.redirectUri,
    ),
  }),
);

/**
 * Who did what, to which account.
 *
 * Owner-scoped so it sits behind the same per-tenant RLS policy as the accounts
 * it describes — an audit trail readable across tenants would be its own leak.
 *
 * Reserved: nothing writes to this table yet. When something does, it carries
 * NO token, ciphertext, or tool arguments. Only the action and the
 * account it happened to. Audit rows get shipped to log aggregators and read by
 * people who should never encounter a credential, and `detail` is jsonb, which
 * makes it exactly the field someone would be tempted to widen.
 */
export const auditLog = pgTable(
  'audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id').notNull(),
    action: text('action').notNull(),
    provider: text('provider'),
    alias: text('alias'),
    connectedAccountId: uuid('connected_account_id'),
    detail: jsonb('detail').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    ownerCreated: index('audit_log_owner_created_idx').on(t.ownerId, t.createdAt),
  }),
);

/** Reserved, like `audit_log`: nothing writes to it yet. */
export const tokenRefreshLog = pgTable('token_refresh_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  connectedAccountId: uuid('connected_account_id').notNull(),
  attemptedAt: timestamp('attempted_at', { withTimezone: true }).defaultNow().notNull(),
  outcome: text('outcome').notNull(), // success | transient_error | terminal_error | ambiguous_timeout
  errorCode: text('error_code'),
  triggeredBy: text('triggered_by').notNull(), // scheduler | on_demand
});

/**
 * Passkeys that approve changes (0003_approver_passkeys.sql).
 *
 * A person with a live row here approves every change on the approval page,
 * with a passkey. Public keys only: the private key never leaves the device.
 * Owner-scoped behind the same per-tenant RLS policy as `connected_accounts`.
 * Rows are never deleted; removing a passkey sets `removed_at`.
 */
export const approverPasskeys = pgTable(
  'approver_passkeys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id').notNull(),
    /** base64url, as the browser reports it. */
    credentialId: text('credential_id').notNull(),
    /** base64url of the COSE public key. */
    publicKey: text('public_key').notNull(),
    signCount: bigint('sign_count', { mode: 'number' }).notNull().default(0),
    transports: text('transports').array().notNull().default([]),
    label: text('label').notNull(),
    /** The one-time link it was registered with. Unique: a link registers once. */
    enrollmentId: text('enrollment_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    removedAt: timestamp('removed_at', { withTimezone: true }),
  },
  // Mirrors 0003_approver_passkeys.sql, partial index included.
  (t) => ({
    signCountCk: check('approver_passkeys_sign_count_ck', sql`${t.signCount} >= 0`),
    labelCk: check('approver_passkeys_label_ck', sql`char_length(${t.label}) between 1 and 60`),
    credential: uniqueIndex('approver_passkeys_credential_uq').on(t.credentialId),
    enrollment: uniqueIndex('approver_passkeys_enrollment_uq').on(t.enrollmentId),
    owner: index('approver_passkeys_owner_idx')
      .on(t.ownerId)
      .where(sql`${t.removedAt} is null`),
  }),
);

export type ConnectedAccount = typeof connectedAccounts.$inferSelect;
export type ConnectedAccountInsert = typeof connectedAccounts.$inferInsert;

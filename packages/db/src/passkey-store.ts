/**
 * Passkeys that approve changes (0003_approver_passkeys.sql).
 *
 * A person with a live passkey here approves every change on the approval
 * page, with that passkey, and nowhere else. "Does this person have one?" is
 * asked before every change, so it is the cheapest question here.
 *
 * Only public keys are stored. Every statement runs in the owner's scope, so
 * the per-tenant row-level security policy is the backstop for the `owner_id`
 * clauses below. Rows are never deleted: removing passkeys sets `removed_at`.
 */

import { and, eq, isNull, sql } from 'drizzle-orm';
import type { RosterDb } from './client';
import { asUniqueViolation } from './query-errors';
import { inOwnerScope } from './owner-scope';
import { approverPasskeys, auditLog } from './schema';

export interface StoredPasskey {
  /** base64url, as the browser reports it. */
  credentialId: string;
  /** base64url of the COSE public key. */
  publicKey: string;
  signCount: number;
  transports: string[];
  label: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}

export interface NewPasskey {
  ownerId: string;
  credentialId: string;
  publicKey: string;
  signCount: number;
  transports: string[];
  label: string;
  /** The one-time link it was registered with. A link registers one passkey. */
  enrollmentId: string;
}

/** An operator's link was used already: it registered a passkey, or removed them, before. */
export class PasskeyLinkUsedError extends Error {
  constructor() {
    super('This link has been used.');
    this.name = 'PasskeyLinkUsedError';
  }
}

/** This passkey is registered already. */
export class PasskeyAlreadyRegisteredError extends Error {
  constructor() {
    super('This passkey is registered already.');
    this.name = 'PasskeyAlreadyRegisteredError';
  }
}

export interface PasskeyStore {
  /** Whether the person has a live passkey. Asked before every change. */
  hasAny(ownerId: string): Promise<boolean>;
  /** The person's live passkeys, oldest first. */
  list(ownerId: string): Promise<StoredPasskey[]>;
  /**
   * Keep a newly registered passkey. With `replace`, the person's other
   * passkeys are removed in the same transaction, so there is no moment in
   * which they have none: a lost passkey is replaced, not reset.
   *
   * @throws PasskeyLinkUsedError when its link registered one before.
   * @throws PasskeyAlreadyRegisteredError when the passkey is here already.
   */
  add(passkey: NewPasskey, opts?: { replace?: boolean }): Promise<void>;
  /**
   * Note that a passkey approved something, and its use counter.
   *
   * The counter only moves forward. Returns false when the passkey is not the
   * person's or was removed, so a caller never treats it as used.
   */
  recordUse(ownerId: string, credentialId: string, signCount: number, at: Date): Promise<boolean>;
  /**
   * Remove all of the person's passkeys. Returns how many were live.
   *
   * With `linkId`, the id of the operator's reset link, it works once per
   * link: the link is recorded in the audit log in the same transaction.
   *
   * @throws PasskeyLinkUsedError when that link removed passkeys before.
   */
  removeAll(ownerId: string, at: Date, linkId?: string): Promise<number>;
}

const ENROLLMENT_UQ = 'approver_passkeys_enrollment_uq';
/** The audit action for removed passkeys, which also records a reset link as spent. */
const REMOVED = 'passkey.removed';
const CREDENTIAL_UQ = 'approver_passkeys_credential_uq';

type PasskeyRow = typeof approverPasskeys.$inferSelect;

function toPasskey(row: PasskeyRow): StoredPasskey {
  return {
    credentialId: row.credentialId,
    publicKey: row.publicKey,
    signCount: row.signCount,
    transports: row.transports,
    label: row.label,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
  };
}

export class PostgresPasskeyStore implements PasskeyStore {
  constructor(private readonly db: RosterDb) {}

  private mine(ownerId: string) {
    return and(eq(approverPasskeys.ownerId, ownerId), isNull(approverPasskeys.removedAt));
  }

  async hasAny(ownerId: string): Promise<boolean> {
    return inOwnerScope(this.db, ownerId, async (tx) => {
      const rows = await tx
        .select({ one: sql<number>`1` })
        .from(approverPasskeys)
        .where(this.mine(ownerId))
        .limit(1);
      return rows.length > 0;
    });
  }

  async list(ownerId: string): Promise<StoredPasskey[]> {
    return inOwnerScope(this.db, ownerId, async (tx) => {
      const rows = await tx
        .select()
        .from(approverPasskeys)
        .where(this.mine(ownerId))
        .orderBy(approverPasskeys.createdAt);
      return rows.map(toPasskey);
    });
  }

  async add(passkey: NewPasskey, opts: { replace?: boolean } = {}): Promise<void> {
    try {
      await inOwnerScope(this.db, passkey.ownerId, async (tx) => {
        // Before the insert, in its transaction: if the insert is refused (a
        // used link, a known passkey), the old passkeys stay.
        const replaced = opts.replace
          ? await tx
              .update(approverPasskeys)
              .set({ removedAt: sql`now()` })
              .where(this.mine(passkey.ownerId))
              .returning({ id: approverPasskeys.id })
          : [];
        await tx.insert(approverPasskeys).values({
          ownerId: passkey.ownerId,
          credentialId: passkey.credentialId,
          publicKey: passkey.publicKey,
          signCount: passkey.signCount,
          transports: passkey.transports,
          label: passkey.label,
          enrollmentId: passkey.enrollmentId,
        });
        // In the same transaction: the audit row commits with the passkey or
        // not at all. The label only, never a key.
        await tx.insert(auditLog).values({
          ownerId: passkey.ownerId,
          action: 'passkey.registered',
          detail: opts.replace
            ? { label: passkey.label, replaced: replaced.length }
            : { label: passkey.label },
        });
      });
    } catch (err) {
      const unique = asUniqueViolation(err);
      if (unique?.constraintName === ENROLLMENT_UQ) throw new PasskeyLinkUsedError();
      if (unique?.constraintName === CREDENTIAL_UQ) throw new PasskeyAlreadyRegisteredError();
      throw err;
    }
  }

  async recordUse(
    ownerId: string,
    credentialId: string,
    signCount: number,
    at: Date,
  ): Promise<boolean> {
    return inOwnerScope(this.db, ownerId, async (tx) => {
      const updated = await tx
        .update(approverPasskeys)
        .set({
          signCount: sql`greatest(${approverPasskeys.signCount}, ${signCount})`,
          lastUsedAt: at,
        })
        .where(and(this.mine(ownerId), eq(approverPasskeys.credentialId, credentialId)))
        .returning({ id: approverPasskeys.id });
      return updated.length > 0;
    });
  }

  async removeAll(ownerId: string, at: Date, linkId?: string): Promise<number> {
    return inOwnerScope(this.db, ownerId, async (tx) => {
      if (linkId) {
        const used = await tx
          .select({ one: sql<number>`1` })
          .from(auditLog)
          .where(
            and(
              eq(auditLog.ownerId, ownerId),
              eq(auditLog.action, REMOVED),
              sql`${auditLog.detail} ->> 'link' = ${linkId}`,
            ),
          )
          .limit(1);
        if (used.length > 0) throw new PasskeyLinkUsedError();
      }
      const removed = await tx
        .update(approverPasskeys)
        .set({ removedAt: at })
        .where(this.mine(ownerId))
        .returning({ id: approverPasskeys.id });
      // A link is recorded even when there was nothing to remove: it is spent.
      if (removed.length > 0 || linkId) {
        await tx.insert(auditLog).values({
          ownerId,
          action: REMOVED,
          detail: linkId ? { count: removed.length, link: linkId } : { count: removed.length },
        });
      }
      return removed.length;
    });
  }
}

interface MemoryRow extends StoredPasskey {
  ownerId: string;
  enrollmentId: string;
  removedAt: Date | null;
}

/** In-memory store for dev and tests. Same contract, no persistence. */
export class InMemoryPasskeyStore implements PasskeyStore {
  private readonly rows: MemoryRow[] = [];
  private readonly spentResetLinks = new Set<string>();

  private mine(ownerId: string): MemoryRow[] {
    return this.rows.filter((row) => row.ownerId === ownerId && row.removedAt === null);
  }

  async hasAny(ownerId: string): Promise<boolean> {
    return this.mine(ownerId).length > 0;
  }

  async list(ownerId: string): Promise<StoredPasskey[]> {
    return this.mine(ownerId).map(({ ownerId: _o, enrollmentId: _e, removedAt: _r, ...p }) => ({
      ...p,
      transports: [...p.transports],
    }));
  }

  async add(passkey: NewPasskey, opts: { replace?: boolean } = {}): Promise<void> {
    // Across removed rows too, as the unique indexes are.
    if (this.rows.some((row) => row.enrollmentId === passkey.enrollmentId)) {
      throw new PasskeyLinkUsedError();
    }
    if (this.rows.some((row) => row.credentialId === passkey.credentialId)) {
      throw new PasskeyAlreadyRegisteredError();
    }
    if (opts.replace) for (const row of this.mine(passkey.ownerId)) row.removedAt = new Date();
    this.rows.push({
      ...passkey,
      transports: [...passkey.transports],
      createdAt: new Date(),
      lastUsedAt: null,
      removedAt: null,
    });
  }

  async recordUse(
    ownerId: string,
    credentialId: string,
    signCount: number,
    at: Date,
  ): Promise<boolean> {
    const row = this.mine(ownerId).find((r) => r.credentialId === credentialId);
    if (!row) return false;
    row.signCount = Math.max(row.signCount, signCount);
    row.lastUsedAt = at;
    return true;
  }

  async removeAll(ownerId: string, at: Date, linkId?: string): Promise<number> {
    if (linkId && this.spentResetLinks.has(linkId)) throw new PasskeyLinkUsedError();
    const live = this.mine(ownerId);
    for (const row of live) row.removedAt = at;
    if (linkId) this.spentResetLinks.add(linkId);
    return live.length;
  }
}

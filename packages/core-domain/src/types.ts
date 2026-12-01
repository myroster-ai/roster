/**
 * Shared domain types. Pure — no I/O, no dependencies.
 */

/**
 * Account lifecycle status.
 * - `reauth_required_system` is distinct from `needs_reauth`: it means Roster
 *   lost the ability to use the token (e.g. a KMS key event), NOT that the user
 *   revoked upstream. The distinction drives honest messaging and postmortems.
 */
export type AccountStatus =
  | 'active'
  | 'expiring'
  | 'refreshing'
  | 'verify_needed'
  | 'needs_reauth'
  | 'reauth_required_system'
  | 'revoked';

/**
 * What Roster may do on one connected account.
 * - `ask`: every write asks the person first. The default.
 * - `read-only`: every write is refused before anyone is asked, so a wrong
 *   account pick costs a refused call instead of a prompt someone might approve.
 *
 * There is deliberately no mode that skips the prompt.
 */
export type WriteMode = 'ask' | 'read-only';

export const WRITE_MODES: readonly WriteMode[] = ['ask', 'read-only'];

export function isWriteMode(value: unknown): value is WriteMode {
  return typeof value === 'string' && (WRITE_MODES as readonly string[]).includes(value);
}

/** Identifies one connected account, always scoped to the owner. */
export interface AliasKey {
  ownerId: string;
  provider: string;
  alias: string;
}

/** Deterministic string key for caches/registries. Includes ownerId — never omit it. */
export function aliasKeyString(k: AliasKey): string {
  return `${k.ownerId}::${k.provider}::${k.alias}`;
}

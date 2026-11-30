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

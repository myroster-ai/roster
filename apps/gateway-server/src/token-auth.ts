/**
 * API tokens: how a self-hosted Roster knows who is calling.
 *
 * The operator lists one entry per person in `ROSTER_TOKENS`:
 *
 *     ROSTER_TOKENS=alice:sha256:<hex>,bob:sha256:<hex>
 *
 * and each person's MCP client sends their token as `Authorization: Bearer …`.
 * Four properties are deliberate, and each closes a specific failure:
 *
 *  1. THE CONFIGURATION HOLDS HASHES, NEVER TOKENS. Compose files get committed,
 *     env dumps get pasted into issues, and backups get copied around. A hash
 *     that leaks that way authenticates nobody. Plain SHA-256 is enough here,
 *     and a slow password hash would buy nothing: the input is 256 bits of
 *     randomness, not something a person chose, so there is no dictionary to
 *     run. (This is the same reasoning GitHub applies to its own API tokens.)
 *
 *     One exception, opt-in: `ROSTER_TOKEN` holds a single token in plain form,
 *     for hosts that deploy from a form and cannot run the token command first
 *     (a Railway template generates it). There the token sits in the host's
 *     encrypted settings next to `ROSTER_MASTER_KEY`, which already unlocks
 *     every stored account, so it adds little. See `plainTokenEntry`.
 *
 *  2. ONLY GENERATED TOKENS ARE ACCEPTED. A presented token must have the exact
 *     shape `generateToken` produces before it is even hashed. Without this an
 *     operator could hash the word "password", list it, and have a credential
 *     vault guarded by it — the configuration would look exactly as careful as
 *     a real one.
 *
 *  3. THE OWNER IS DERIVED FROM THE NAME, NOT THE TOKEN. Rotating alice's token
 *     — new token, new hash, same name — leaves her connected accounts where
 *     they are. Removing her entry locks her out without touching her data, and
 *     putting it back restores access. A token that WAS the identity would make
 *     every rotation a data migration.
 *
 *  4. THE OWNER IS NEVER READ FROM THE REQUEST. Not a header, not a query
 *     parameter, not a tool argument. The token decides, or nobody does.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  UnauthenticatedError,
  bearerTokenFrom,
  type OwnerResolver,
  type OwnerResolverKind,
} from './auth.js';

/** Marks a string as a Roster token, for people and for secret scanners. */
export const TOKEN_PREFIX = 'rst_';

/**
 * `rst_` + 32 random bytes as base64url, which is always exactly 43 characters.
 *
 * Anchored and exact-length on purpose — see property 2 above.
 */
const TOKEN_SHAPE = /^rst_[A-Za-z0-9_-]{43}$/;

/**
 * Who a token belongs to. Lowercase only, rather than normalised: `Alice` and
 * `alice` silently becoming one owner — or two — is the kind of surprise that
 * is cheaper to refuse than to explain.
 */
const NAME_SHAPE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const HASH_SHAPE = /^[0-9a-f]{64}$/;

/**
 * Fixed forever. Owner ids are derived from this plus the token name, so
 * changing it would detach every connected account from its owner on the next
 * start. It has no other meaning and is not a secret.
 */
const OWNER_NAMESPACE = 'roster:owner:v1:';

export interface TokenEntry {
  /** The person or agent this token was issued to. Not a secret. */
  name: string;
  /** SHA-256 of the token, as raw bytes. */
  hash: Buffer;
  /** The owner every account connected with this token belongs to. */
  ownerId: string;
}

/** A new token. Shown to a person once and stored nowhere by Roster. */
export function generateToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

/** Lowercase hex SHA-256 — the form that goes into `ROSTER_TOKENS`. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** True for a name `ROSTER_TOKENS` will accept. */
export function isValidTokenName(name: string): boolean {
  return NAME_SHAPE.test(name);
}

/** The `ROSTER_TOKENS` entry for a name and its token. Contains no secret. */
export function formatTokenEntry(name: string, token: string): string {
  return `${name}:sha256:${hashToken(token)}`;
}

/**
 * The entry for a token given in plain form (`ROSTER_TOKEN`).
 *
 * Held to the same rules as a presented token: only the shape
 * `generateToken` produces is accepted, so a hand-typed password cannot become
 * a credential. Errors never repeat the token: a startup error is a log line.
 */
export function plainTokenEntry(name: string, token: string): TokenEntry {
  if (!isValidTokenName(name)) {
    throw new Error(
      `ROSTER_TOKEN_NAME is not a valid name. Names are 1-64 characters: lowercase ` +
        `letters, digits, dot, dash and underscore, starting with a letter or digit.`,
    );
  }
  if (!TOKEN_SHAPE.test(token)) {
    throw new Error(
      `ROSTER_TOKEN is not a Roster token. It must be "rst_" followed by 43 characters ` +
        `(letters, digits, "-" and "_"), as the token command or a deploy template makes it.`,
    );
  }
  return {
    name,
    hash: createHash('sha256').update(token, 'utf8').digest(),
    ownerId: ownerIdForName(name),
  };
}

/**
 * The owner id for a token name.
 *
 * `owner_id` is a `uuid` column, so the name cannot be stored as it is. The
 * derivation is a SHA-256 of a fixed namespace plus the name, laid out as a
 * version-8 UUID (RFC 9562 §5.8 — the version reserved for exactly this:
 * application-defined contents). Deterministic, so the same name is the same
 * owner on every start and every replica, with nothing to store or look up.
 *
 * A test pins known outputs. If that test ever needs changing, the change
 * orphans every existing account.
 */
export function ownerIdForName(name: string): string {
  const bytes = createHash('sha256')
    .update(OWNER_NAMESPACE + name, 'utf8')
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x80; // version 8
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80; // RFC 9562 variant
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

/**
 * Parse `ROSTER_TOKENS`.
 *
 * Entries are separated by commas or whitespace, so the value can be one line
 * in an env file or one entry per line in a YAML block. Every malformed entry
 * throws, naming the entry by POSITION and by name where there is one: an entry
 * that was silently skipped is a person who cannot sign in and an operator with
 * no idea why.
 *
 * Error messages never echo the hash field. It is not a secret when it is
 * well-formed — but the commonest way to get this wrong is pasting the TOKEN
 * where the hash belongs, and a startup error that repeated it would write a
 * live credential into the log.
 */
export function parseTokenEntries(raw: string): TokenEntry[] {
  const parts = raw
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  const entries: TokenEntry[] = [];
  const names = new Set<string>();
  const hashes = new Set<string>();

  parts.forEach((part, index) => {
    const where = `ROSTER_TOKENS entry ${index + 1}`;
    const fields = part.split(':');
    const [name, algorithm, hash] = fields;

    if (fields.length !== 3 || !name || !algorithm || !hash) {
      throw new Error(
        `${where} is not in the form "name:sha256:<hash>". Generate an entry with ` +
          `the token command ("roster token <name>") rather than writing one by hand.`,
      );
    }
    if (!isValidTokenName(name)) {
      throw new Error(
        `${where} has an invalid name. Names are 1-64 characters: lowercase letters, ` +
          `digits, dot, dash and underscore, starting with a letter or digit.`,
      );
    }
    if (algorithm !== 'sha256') {
      throw new Error(`${where} ("${name}") names an unsupported hash. Only "sha256" is accepted.`);
    }
    if (hash.startsWith(TOKEN_PREFIX)) {
      throw new Error(
        `${where} ("${name}") contains a TOKEN where its SHA-256 hash belongs. ` +
          `ROSTER_TOKENS holds hashes only. Treat that token as leaked: generate a ` +
          `new one and use the entry the token command prints.`,
      );
    }
    if (!HASH_SHAPE.test(hash)) {
      throw new Error(
        `${where} ("${name}") does not carry a SHA-256 hash (64 lowercase hex characters).`,
      );
    }
    if (names.has(name)) {
      throw new Error(
        `ROSTER_TOKENS lists "${name}" more than once. One entry per name: to rotate a ` +
          `token, replace the entry rather than adding a second.`,
      );
    }
    if (hashes.has(hash)) {
      // Two names on one token would make "who is calling" depend on entry
      // order, and would let one person's token act as another person.
      throw new Error(
        `${where} ("${name}") reuses the token of an earlier entry. Every name needs its own token.`,
      );
    }

    names.add(name);
    hashes.add(hash);
    entries.push({ name, hash: Buffer.from(hash, 'hex'), ownerId: ownerIdForName(name) });
  });

  return entries;
}

/** Why a presented credential was refused. Never includes the credential. */
export type TokenRefusal = 'malformed' | 'unknown';

/**
 * The entry a presented token belongs to, or why it belongs to none.
 *
 * The one place a token is compared, shared by the two things that accept one:
 * a request's `Authorization` header and the sign-in page (sign-in.ts).
 *
 * Every entry is compared, with no early exit, using a constant-time
 * comparison. What is compared is a hash of the presented token, so timing
 * could at most reveal bits of a hash — which is not a way back to a token.
 * The loop is written this way regardless: it costs nothing at this size and
 * leaves no argument to have about it.
 */
export function matchToken(
  entries: readonly TokenEntry[],
  token: string,
): { entry: TokenEntry } | { refusal: TokenRefusal } {
  if (!TOKEN_SHAPE.test(token)) return { refusal: 'malformed' };
  const presented = createHash('sha256').update(token, 'utf8').digest();
  let match: TokenEntry | null = null;
  for (const entry of entries) {
    if (timingSafeEqual(presented, entry.hash)) match = entry;
  }
  return match ? { entry: match } : { refusal: 'unknown' };
}

export interface TokenOwnerResolverOptions {
  entries: readonly TokenEntry[];
  /**
   * Called for every refused credential. A refusal is worth a log line — it is
   * the only signal separating "nobody is using this" from "everybody is being
   * turned away for one fixable reason".
   */
  onReject?: (reason: TokenRefusal) => void;
}

/**
 * Resolves the caller from an API token.
 *
 * Note what is NOT here: any handling of `x-roster-owner`. That header belongs
 * to `DevOwnerResolver` alone, and the two are never built together, so no
 * request can choose the weaker path by choosing which header to send.
 */
export class TokenOwnerResolver implements OwnerResolver {
  readonly kind: OwnerResolverKind = 'token';
  private readonly entries: readonly TokenEntry[];

  constructor(private readonly opts: TokenOwnerResolverOptions) {
    if (opts.entries.length === 0) {
      // A resolver with no entries refuses everyone, which looks identical to a
      // working one from outside. Refuse to exist instead.
      throw new Error('TokenOwnerResolver needs at least one token entry');
    }
    this.entries = opts.entries;
  }

  async resolve(headers: Record<string, string | undefined>): Promise<string> {
    const token = bearerTokenFrom(headers);
    if (!token) {
      // No error code when no credentials were presented at all — RFC 6750 §3.1.
      throw new UnauthenticatedError('No API token presented');
    }

    const result = matchToken(this.entries, token);
    if ('entry' in result) return result.entry.ownerId;

    this.opts.onReject?.(result.refusal);
    if (result.refusal === 'malformed') {
      throw new UnauthenticatedError('Presented credential is not a Roster token', {
        error: 'invalid_token',
        description: 'Not a Roster API token',
      });
    }
    throw new UnauthenticatedError('Presented token matches no configured entry', {
      error: 'invalid_token',
      description: 'Unknown or revoked API token',
    });
  }

  nameFor(ownerId: string): string | undefined {
    return this.entries.find((entry) => entry.ownerId === ownerId)?.name;
  }
}

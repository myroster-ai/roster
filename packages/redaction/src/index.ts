/**
 * Secret redaction + canary harness.
 *
 * Nothing token-shaped may ever reach logs, error payloads, or tool results.
 * `scanForSecrets` powers CI canary tests: plant a fake token, run the flow,
 * fail the build if it surfaces anywhere in captured output.
 */

export interface SecretPattern {
  name: string;
  /** Must carry the `g` flag — matchAll and replace both depend on it. */
  re: RegExp;
}

/**
 * Generic shapes plus providers whose token format is well known.
 *
 * Deliberately not the whole story. A missing pattern used to mean silent
 * pass-through: Linear's `lin_api_` shape was absent while a Linear connector
 * shipped, and two call sites compensated by stripping the exact token by hand.
 * Connectors now DECLARE their shapes (`secretPatterns` on ConnectorDefinition)
 * and register them at startup, so the default is coverage rather than omission.
 * Plural: Linear issues two unrelated formats, and assuming one left every
 * OAuth token unredacted while the conformance test reported green.
 */
const BUILTIN_PATTERNS: SecretPattern[] = [
  // Roster's own API tokens (apps/gateway-server/src/token-auth.ts).
  { name: 'roster-token', re: /\brst_[A-Za-z0-9_-]{20,}/g },
  // The password in `scheme://user:password@host`, which is what DATABASE_URL
  // looks like. Only the password is matched, so the rest of the address stays
  // readable in an error. A port is not mistaken for one: it is followed by `/`
  // or the end of the address, never by `@`.
  { name: 'url-password', re: /(?<=:\/\/[^\s:/@]{1,256}:)[^\s@/]{1,1024}(?=@)/g },
  { name: 'google-access', re: /ya29\.[A-Za-z0-9._-]+/g },
  { name: 'google-refresh', re: /1\/\/[A-Za-z0-9._-]{20,}/g },
  { name: 'slack', re: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  // Slack's rotating tokens, which the pattern above does not match. Slack is
  // no longer a connector, but accounts connected before its removal keep
  // their tokens stored until they are disconnected, so these stay built in.
  { name: 'slack-rotating-access', re: /\bxoxe\.xox[a-z]-[-A-Za-z0-9]{20,}/g },
  { name: 'slack-refresh', re: /\bxoxe-[-A-Za-z0-9]{20,}/g },
  { name: 'github', re: /gh[pousr]_[A-Za-z0-9]{20,}/g },
  // `:` included: Linear's, Cloudflare's and Notion's tokens are `uuid:…:…`,
  // and stopping at the first colon masked only the uuid, the part that is not
  // secret, and left the rest in the clear.
  { name: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/:-]{16,}=*/g },
  // A match may only START where the run of token characters starts. With `\b`
  // instead, text like `eyJ-eyJ-eyJ-…` with no dot restarts the search at every
  // `-eyJ`, and each restart scans to the end: 90 KB of it took 1.7 s, and a
  // stranger can put that text into a log line. The price is that a token stuck
  // directly after a `-` is not masked, just as `\b` never masked one stuck
  // after a letter, a digit or `_`.
  {
    name: 'jwt',
    re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  },
];

/**
 * Built-ins plus anything connectors have contributed this process.
 *
 * Each entry is a CLONE of the caller's RegExp, never the object itself. A
 * `g`-flag RegExp carries a mutable `lastIndex` and `matchAll` honours it, so a
 * connector that calls `.test()` on its own pattern could otherwise make a scan
 * start mid-string and silently miss a token at the beginning — in the very
 * function meant to find leaks. Cloning once at registration costs nothing and
 * puts the object beyond anyone else's reach.
 */
interface StoredPattern {
  name: string;
  re: RegExp;
}

function clonePattern(p: SecretPattern): StoredPattern {
  return { name: p.name, re: new RegExp(p.re.source, p.re.flags) };
}

const SECRET_PATTERNS: StoredPattern[] = BUILTIN_PATTERNS.map(clonePattern);

/**
 * Flags a pattern must and must not have.
 *
 * `g` is required — `matchAll` throws without it and `replace` would stop after
 * one hit. `y` (sticky) is REFUSED: it anchors matching at `lastIndex`, so a
 * pattern that looks correct silently matches only at offset 0 and a token
 * anywhere else in a log line is never redacted.
 */
export function assertUsableFlags(name: string, re: RegExp): void {
  if (!re.global) throw new Error(`Secret pattern "${name}" must use the g flag`);
  if (re.sticky) {
    throw new Error(
      `Secret pattern "${name}" must not use the y (sticky) flag: it would only ever ` +
        `match at the start of a string, silently leaving tokens elsewhere unredacted.`,
    );
  }
}

/**
 * Add a provider's token shape.
 *
 * Re-registering the SAME pattern is a no-op, so repeated startup is harmless.
 * Re-registering the same NAME with a different expression throws: silently
 * keeping the first would mean a connector's real tokens are never redacted,
 * with nothing to indicate why.
 */
export function registerSecretPattern(pattern: SecretPattern): void {
  assertUsableFlags(pattern.name, pattern.re);
  const existing = SECRET_PATTERNS.find((p) => p.name === pattern.name);
  if (existing) {
    if (existing.re.source === pattern.re.source && existing.re.flags === pattern.re.flags) return;
    throw new Error(
      `Secret pattern name "${pattern.name}" is already registered with a different ` +
        `expression. Rename one — otherwise the second provider's tokens are never redacted.`,
    );
  }
  SECRET_PATTERNS.push(clonePattern(pattern));
}

/** Names of every active pattern. Used by the connector conformance test. */
export function registeredPatternNames(): string[] {
  return SECRET_PATTERNS.map((p) => p.name);
}

/**
 * Test-only: drop connector-contributed patterns, keeping the built-ins.
 *
 * Allowed ONLY under an explicitly recognised test environment. Refusing just
 * `production` was the wrong default: with NODE_ENV unset, or set to `staging`
 * or `dev`, a stray call would strip every pattern registered at startup and let
 * provider tokens through in the clear for the rest of the process — silently,
 * since nothing downstream re-checks. Unrecognised environments now fail closed.
 */
export function resetSecretPatterns(): void {
  const isTest = process.env.NODE_ENV === 'test' || process.env.VITEST !== undefined;
  if (!isTest) {
    throw new Error(
      'resetSecretPatterns() is test-only. Refusing to drop registered patterns ' +
        `outside a test environment (NODE_ENV=${process.env.NODE_ENV ?? 'unset'}).`,
    );
  }
  SECRET_PATTERNS.length = 0;
  SECRET_PATTERNS.push(...BUILTIN_PATTERNS.map(clonePattern));
}

export interface SecretMatch {
  name: string;
  value: string;
}

/**
 * Return every secret-shaped substring found (for canary assertions).
 *
 * `lastIndex` is reset before each use: `matchAll` starts from it, and these
 * objects are reused across calls. Compiling a fresh RegExp per call would also
 * work but costs roughly double on a path that runs per log line.
 */
export function scanForSecrets(text: string): SecretMatch[] {
  const found: SecretMatch[] = [];
  for (const p of SECRET_PATTERNS) {
    p.re.lastIndex = 0;
    for (const m of text.matchAll(p.re)) {
      found.push({ name: p.name, value: m[0] });
    }
  }
  return found;
}

/** Replace any secret-shaped substring with a placeholder. Use before logging. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const p of SECRET_PATTERNS) {
    // `replace` resets lastIndex itself for a global regex, but doing it here
    // too keeps both entry points reading the same way.
    p.re.lastIndex = 0;
    out = out.replace(p.re, '[REDACTED]');
  }
  return out;
}

/** Mask PII like an email for logs: a***@d***. */
export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at < 1) return '***';
  const local = email[0] + '***';
  const domain = email[at + 1] ? email[at + 1] + '***' : '***';
  return `${local}@${domain}`;
}

/** Throw if any secret is present. Wire into the e2e canary path. */
export function assertNoSecrets(text: string): void {
  const hits = scanForSecrets(text);
  if (hits.length > 0) {
    throw new Error(`Secret leak detected: ${hits.map((h) => h.name).join(', ')}`);
  }
}

/**
 * Which authentication the gateway runs, decided ONCE at startup.
 *
 * This module exists to make one class of mistake impossible rather than
 * unlikely. Roster holds other people's provider tokens; the failure mode it
 * cannot survive is a deployment that *looks* authenticated and is not. So
 * every ambiguous configuration here ends in a thrown error at boot, never in a
 * default, a warning, or a fallback:
 *
 *   dev mode AND API tokens     → refuse (a caller must not get to choose)
 *   dev mode on a public URL    → refuse (that is the credential-vault scenario)
 *   dev mode with NODE_ENV=prod → refuse
 *   tokens over plain http      → refuse, unless the URL is loopback
 *   neither configured          → refuse (a server that 401s everything is not
 *                                 "secure", it is broken while looking healthy)
 *   browser sign-in in dev mode → refuse
 *   browser sign-in without a public https address, or with a bad key → refuse
 *
 * Refusing at startup rather than per request is deliberate: a misconfiguration
 * should cost a failed start, not a quiet week of 401s or — far worse — a quiet
 * week of unauthenticated access.
 */

import { DevOwnerResolver, type OwnerResolver } from './auth.js';
import { devOwnerId, isDevMode, type Env } from './deps.js';
import { BrowserSignIn, SignInOwnerResolver } from './sign-in.js';
import { WriteApprovals } from './write-approvals.js';
import { ApproverPasskeys } from './passkeys.js';
import type { PasskeyStore } from '@roster/db';
import {
  TokenOwnerResolver,
  parseTokenEntries,
  plainTokenEntry,
  type TokenEntry,
  type TokenRefusal,
} from './token-auth.js';

export interface AuthSetup {
  resolver: OwnerResolver;
  /**
   * Present when browser sign-in is on. The HTTP layer mounts its page and
   * endpoints, and points a 401 at them.
   */
  signIn?: BrowserSignIn;
  /**
   * Present with sign-in: the page where a person approves a change asked for
   * from a client that cannot show Roster's prompt.
   */
  approvals?: WriteApprovals;
  /**
   * Present with sign-in: makes the passkey service once the store exists
   * (the store is opened after authentication is decided; see http.ts). It
   * holds the sign-in key, which is why it is made here and not there.
   */
  makePasskeys?: (store: PasskeyStore) => ApproverPasskeys;
  /** Startup lines for the log. Never contains secrets. */
  notes: string[];
}

function trimmed(env: Env, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

/**
 * Hosts that only a process on this machine can reach.
 *
 * `0.0.0.0` is deliberately NOT here. It is the bind-every-interface address,
 * so a base URL naming it is evidence of a container or LAN deployment —
 * reachable at the machine's real addresses even though `0.0.0.0` itself is not
 * routable. Treating it as loopback would weaken both callers at once: the
 * dev-mode gate (an owner-switch header on an all-interfaces listener) and the
 * plain-http gate. Erring public is this file's stated bias; a developer who
 * meant localhost only pays for a clearer message.
 */
function isLoopbackHost(hostname: string): boolean {
  return /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)$/i.test(hostname);
}

/**
 * A URL that something other than this machine could plausibly load.
 *
 * Used as the "is this deployed?" signal for the dev-mode gate. Deliberately
 * conservative in the unsafe direction: an unparseable URL counts as public,
 * because failing to recognise a public URL is the expensive error here and
 * failing to recognise a local one only costs a clearer message.
 */
export function looksPubliclyReachable(raw: string): boolean {
  try {
    return !isLoopbackHost(new URL(raw).hostname);
  } catch {
    return true;
  }
}

/** The name `ROSTER_TOKEN` signs in as when `ROSTER_TOKEN_NAME` is not set. */
export const DEFAULT_PLAIN_TOKEN_NAME = 'me';

/**
 * Read `ROSTER_TOKENS` and `ROSTER_TOKEN`, or null when neither is set.
 *
 * Blank counts as unset on purpose: `ROSTER_TOKENS=` in an env file is what a
 * template looks like before anyone fills it in, and it must reach the
 * "nothing is configured" refusal below rather than a parse error about an
 * entry that is not there.
 *
 * `ROSTER_TOKEN` is one token in plain form, for hosts that deploy from a form
 * (see `plainTokenEntry`). It may sit next to `ROSTER_TOKENS`, under a name of
 * its own and with a token of its own.
 */
export function readTokenEntries(env: Env): TokenEntry[] | null {
  const raw = trimmed(env, 'ROSTER_TOKENS');
  const plain = trimmed(env, 'ROSTER_TOKEN');
  if (!raw && !plain) return null;

  const entries = raw ? parseTokenEntries(raw) : [];
  // Reachable with a value made only of separators, e.g. ROSTER_TOKENS=",".
  if (raw && entries.length === 0) {
    throw new Error('ROSTER_TOKENS is set but contains no entries.');
  }
  if (!plain) return entries;

  const entry = plainTokenEntry(
    trimmed(env, 'ROSTER_TOKEN_NAME') || DEFAULT_PLAIN_TOKEN_NAME,
    plain,
  );
  if (entries.some((other) => other.name === entry.name)) {
    throw new Error(
      `ROSTER_TOKEN signs in as "${entry.name}", and ROSTER_TOKENS lists that name too. ` +
        'One entry per name: set ROSTER_TOKEN_NAME to another name, or remove one of them.',
    );
  }
  if (entries.some((other) => other.hash.equals(entry.hash))) {
    throw new Error(
      'ROSTER_TOKEN is the same token as an entry in ROSTER_TOKENS. Every name needs its own token.',
    );
  }
  return [...entries, entry];
}

/**
 * Refuse dev mode anywhere it could be reached by someone other than the developer.
 *
 * The signals are the ones that cannot be true by accident on a laptop. Note
 * what is NOT a signal: `ROSTER_KMS_KEY`. Verifying the real KMS path locally is
 * legitimate and routine, and a gate that fires on it would train people to work
 * around this function — which costs more safety than the check buys.
 */
export function assertDevModeSafe(env: Env): void {
  if (env.NODE_ENV === 'production') {
    throw new Error(
      'ROSTER_ALLOW_DEV_OWNER=1 with NODE_ENV=production. Dev mode lets any caller ' +
        'claim any owner id via the x-roster-owner header. Refusing to start.',
    );
  }

  const url = trimmed(env, 'ROSTER_PUBLIC_URL');
  if (url && looksPubliclyReachable(url)) {
    throw new Error(
      `ROSTER_ALLOW_DEV_OWNER=1 with ROSTER_PUBLIC_URL=${url}, which is not a loopback ` +
        'address. Dev mode lets any caller claim any owner id via the x-roster-owner ' +
        'header, so on a reachable URL it is an unauthenticated credential vault. ' +
        'Refusing to start. Configure ROSTER_TOKENS instead (see .env.example).',
    );
  }
}

/**
 * Refuse to hand out API tokens over a connection anyone on the path can read.
 *
 * A bearer token is the whole credential: whoever sees it once can use it until
 * it is rotated. So a public URL must be https. Loopback is exempt — nothing
 * leaves the machine — which is what makes a laptop install work with no
 * certificate at all.
 *
 * The gateway itself always listens on plain http; TLS is the job of whatever
 * sits in front of it. This checks the URL people are told to use, which is the
 * only thing the process can know about that.
 */
export function assertTokenTransportSafe(env: Env): void {
  const raw = trimmed(env, 'ROSTER_PUBLIC_URL');
  if (!raw) return;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`ROSTER_PUBLIC_URL is not a valid absolute URL: ${raw.slice(0, 120)}`);
  }
  if (url.protocol === 'https:') return;
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return;
  throw new Error(
    `ROSTER_PUBLIC_URL=${raw.slice(0, 120)} is not https. API tokens and OAuth callbacks ` +
      'would cross the network unencrypted, readable by anything on the path. Put a ' +
      'TLS-terminating reverse proxy in front of Roster and set the https URL. ' +
      '(http is accepted on localhost and 127.0.0.1 only.) Refusing to start.',
  );
}

export interface SignInSettings {
  issuer: string;
  resource: string;
  key: Uint8Array;
}

/**
 * Read the settings for browser sign-in, or null when it is off.
 *
 * `ROSTER_SIGN_IN_KEY` is both the switch and the secret: sign-in is on when
 * the key is set, so there is no way to switch it on without one. Everything
 * else it needs is refused here when it is missing, because a sign-in that
 * starts and cannot be completed looks, from the app, like a server that is
 * down.
 */
export function readSignInSettings(env: Env): SignInSettings | null {
  const rawKey = trimmed(env, 'ROSTER_SIGN_IN_KEY');
  if (!rawKey) return null;

  // Neither message echoes the value.
  const key = Buffer.from(rawKey, 'base64');
  if (key.length !== 32) {
    throw new Error(
      'ROSTER_SIGN_IN_KEY is not a base64-encoded 32-byte key. Generate one with ' +
        '`openssl rand -base64 32`. Refusing to start.',
    );
  }
  // Compared as bytes: the same key written without padding, or in base64url,
  // is still the same key.
  const masterKey = trimmed(env, 'ROSTER_MASTER_KEY');
  if (masterKey && Buffer.from(masterKey, 'base64').equals(key)) {
    throw new Error(
      'ROSTER_SIGN_IN_KEY has the same value as ROSTER_MASTER_KEY. They protect ' +
        'different things and are replaced for different reasons. Generate a second ' +
        'key with `openssl rand -base64 32`. Refusing to start.',
    );
  }

  const rawUrl = trimmed(env, 'ROSTER_PUBLIC_URL');
  let url: URL | null = null;
  try {
    url = rawUrl ? new URL(rawUrl) : null;
  } catch {
    // Reported below with the other shapes that cannot work.
  }
  if (!url || url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(
      'ROSTER_SIGN_IN_KEY is set, which switches on sign-in from the Claude apps, but ' +
        `ROSTER_PUBLIC_URL is ${rawUrl ? rawUrl.slice(0, 120) : 'not set'}. Those apps connect ` +
        "from Anthropic's servers, so this needs the public https address of this " +
        'Roster, with no path (for example https://roster.example.com). Set it, or ' +
        'unset ROSTER_SIGN_IN_KEY. Refusing to start.',
    );
  }
  return { issuer: `${url.origin}/`, resource: `${url.origin}/mcp`, key };
}

export interface AuthSetupOverrides {
  onReject?: (reason: TokenRefusal) => void;
  /** One line per sign-in event worth logging. Never contains a token or a code. */
  onSignInEvent?: (line: string) => void;
}

/**
 * Pick the one resolver this process will use.
 *
 * Returns rather than throws only in the two unambiguous cases. Everything else
 * throws, including "nothing configured": there is no safe default for who the
 * caller is.
 */
export function buildAuthSetup(env: Env, overrides: AuthSetupOverrides = {}): AuthSetup {
  const entries = readTokenEntries(env);
  const dev = isDevMode(env);

  if (dev && entries) {
    // The dangerous case, and the reason this is a refusal rather than a
    // precedence rule. Any precedence — tokens win, dev wins, per-request
    // sniffing — leaves two live mechanisms, and the caller picks which one
    // they face by picking which header to send. There is no ordering of a
    // strong and a weak credential path that is stronger than the weak one.
    throw new Error(
      'ROSTER_ALLOW_DEV_OWNER=1 and API tokens (ROSTER_TOKENS or ROSTER_TOKEN) are both set. These are two ' +
        'different answers to "who is calling", and running both would let a caller ' +
        'choose. Refusing to start. Unset ROSTER_ALLOW_DEV_OWNER to use API tokens, or ' +
        'unset ROSTER_TOKENS for local development.',
    );
  }

  if (dev && trimmed(env, 'ROSTER_SIGN_IN_KEY')) {
    // Signing in proves that a person holds an API token, and dev mode has
    // none: there would be a sign-in page with nothing that could pass it.
    throw new Error(
      'ROSTER_ALLOW_DEV_OWNER=1 and ROSTER_SIGN_IN_KEY are both set. Sign-in from the ' +
        'Claude apps works with API tokens (ROSTER_TOKENS), which dev mode does not ' +
        'use. Unset one of them. Refusing to start.',
    );
  }

  if (entries) {
    assertTokenTransportSafe(env);
    const tokens = new TokenOwnerResolver({ entries, onReject: overrides.onReject });
    // Names, never hashes. A name says who can sign in, which is exactly what
    // an operator reading the log wants confirmed.
    const names = entries.map((entry) => entry.name).join(', ');
    const notes = [`Auth: API tokens — ${entries.length} configured (${names}).`];
    if (trimmed(env, 'ROSTER_TOKEN')) {
      notes.push(
        'Auth: ROSTER_TOKEN holds a token in plain form. Where you can run the token ' +
          'command, a hash in ROSTER_TOKENS is safer.',
      );
    }

    const settings = readSignInSettings(env);
    if (!settings) return { resolver: tokens, notes };

    const signIn = new BrowserSignIn({ ...settings, entries, onEvent: overrides.onSignInEvent });
    const approvals = new WriteApprovals({
      publicOrigin: settings.issuer,
      key: settings.key,
      entries,
      onEvent: overrides.onSignInEvent,
    });
    const makePasskeys = (store: PasskeyStore): ApproverPasskeys =>
      new ApproverPasskeys({
        store,
        publicOrigin: settings.issuer,
        signInKey: settings.key,
        entries,
        onEvent: overrides.onSignInEvent,
      });
    notes.push(
      `Auth: sign-in from the Claude apps and ChatGPT is on. The address to add in the app is ${settings.resource}.`,
      'Auth: changes asked for from an app that cannot show the prompt wait for approval at /approve.',
      'Auth: a person with a passkey approves every change at /approve with it (roster passkey <name>).',
    );
    return {
      resolver: new SignInOwnerResolver(tokens, signIn),
      signIn,
      approvals,
      makePasskeys,
      notes,
    };
  }

  if (dev) {
    assertDevModeSafe(env);
    return {
      resolver: new DevOwnerResolver({ allowDevOwner: true, defaultOwner: devOwnerId(env) }),
      notes: [
        'Auth: DEV MODE — the x-roster-owner header is trusted verbatim. ' +
          'Local use only; no token is validated.',
      ],
    };
  }

  throw new Error(
    'No authentication is configured: neither ROSTER_TOKENS, ROSTER_TOKEN nor ' +
      'ROSTER_ALLOW_DEV_OWNER=1 is set. The gateway would answer 401 to every ' +
      'request while reporting itself healthy. Refusing to start — see .env.example.',
  );
}

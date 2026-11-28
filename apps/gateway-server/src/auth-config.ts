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
 *
 * Refusing at startup rather than per request is deliberate: a misconfiguration
 * should cost a failed start, not a quiet week of 401s or — far worse — a quiet
 * week of unauthenticated access.
 */

import { DevOwnerResolver, type OwnerResolver } from './auth.js';
import { devOwnerId, isDevMode, type Env } from './deps.js';
import {
  TokenOwnerResolver,
  parseTokenEntries,
  type TokenEntry,
  type TokenRefusal,
} from './token-auth.js';

export interface AuthSetup {
  resolver: OwnerResolver;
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

/**
 * Read `ROSTER_TOKENS`, or null when it is unset or blank.
 *
 * Blank counts as unset on purpose: `ROSTER_TOKENS=` in an env file is what a
 * template looks like before anyone fills it in, and it must reach the
 * "nothing is configured" refusal below rather than a parse error about an
 * entry that is not there.
 */
export function readTokenEntries(env: Env): TokenEntry[] | null {
  const raw = trimmed(env, 'ROSTER_TOKENS');
  if (!raw) return null;
  const entries = parseTokenEntries(raw);
  // Reachable with a value made only of separators, e.g. ROSTER_TOKENS=",".
  if (entries.length === 0) {
    throw new Error('ROSTER_TOKENS is set but contains no entries.');
  }
  return entries;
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

export interface AuthSetupOverrides {
  onReject?: (reason: TokenRefusal) => void;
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
      'ROSTER_ALLOW_DEV_OWNER=1 and ROSTER_TOKENS are both set. These are two ' +
        'different answers to "who is calling", and running both would let a caller ' +
        'choose. Refusing to start. Unset ROSTER_ALLOW_DEV_OWNER to use API tokens, or ' +
        'unset ROSTER_TOKENS for local development.',
    );
  }

  if (entries) {
    assertTokenTransportSafe(env);
    const resolver = new TokenOwnerResolver({ entries, onReject: overrides.onReject });
    // Names, never hashes. A name says who can sign in, which is exactly what
    // an operator reading the log wants confirmed.
    const names = entries.map((entry) => entry.name).join(', ');
    return {
      resolver,
      notes: [`Auth: API tokens — ${entries.length} configured (${names}).`],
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
    'No authentication is configured: neither ROSTER_TOKENS nor ' +
      'ROSTER_ALLOW_DEV_OWNER=1 is set. The gateway would answer 401 to every ' +
      'request while reporting itself healthy. Refusing to start — see .env.example.',
  );
}

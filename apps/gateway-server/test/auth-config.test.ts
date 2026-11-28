/**
 * Which authentication runs, and every configuration that must not run at all.
 *
 * The mistakes guarded here are the quiet ones. A gateway that is wide open, or
 * one that turns everybody away, starts just as cleanly as a correct one and
 * passes the same health check. So each ambiguous configuration has a test
 * asserting that it REFUSES TO START — not that it warns, and not that it picks
 * a sensible-looking default.
 */

import { describe, expect, it } from 'vitest';
import {
  assertDevModeSafe,
  assertTokenTransportSafe,
  buildAuthSetup,
  looksPubliclyReachable,
  readTokenEntries,
} from '../src/auth-config';
import { formatTokenEntry, generateToken, ownerIdForName } from '../src/token-auth';
import type { Env } from '../src/deps';

const aliceToken = generateToken();
const TOKENS = [
  formatTokenEntry('alice', aliceToken),
  formatTokenEntry('bob', generateToken()),
].join(',');

function tokenEnv(extra: Env = {}): Env {
  return { ROSTER_TOKENS: TOKENS, ...extra };
}

describe('dev mode and API tokens are mutually exclusive', () => {
  it('refuses to start when both are configured', () => {
    // Any precedence rule would leave two live ways in, and the caller would
    // choose between them by choosing which header to send.
    expect(() => buildAuthSetup(tokenEnv({ ROSTER_ALLOW_DEV_OWNER: '1' }))).toThrow(
      /Refusing to start/,
    );
  });

  it('names both variables so the operator knows which to remove', () => {
    expect(() => buildAuthSetup(tokenEnv({ ROSTER_ALLOW_DEV_OWNER: '1' }))).toThrow(
      /ROSTER_ALLOW_DEV_OWNER=1 and ROSTER_TOKENS/,
    );
  });

  it('builds the token resolver when only tokens are configured', () => {
    expect(buildAuthSetup(tokenEnv()).resolver.kind).toBe('token');
  });

  it('builds the dev resolver when only dev mode is configured', () => {
    expect(buildAuthSetup({ ROSTER_ALLOW_DEV_OWNER: '1' }).resolver.kind).toBe('dev');
  });

  it('refuses to start with no authentication configured at all', () => {
    // Otherwise it would boot and 401 every request while /healthz said ok —
    // a broken deployment that looks like a working one.
    expect(() => buildAuthSetup({})).toThrow(/No authentication is configured/);
  });

  it('treats a blank ROSTER_TOKENS as not configured', () => {
    // What an env template looks like before anyone fills it in. It must reach
    // the clear refusal above, not a parse error about a missing entry.
    expect(() => buildAuthSetup({ ROSTER_TOKENS: '   ' })).toThrow(
      /No authentication is configured/,
    );
    expect(readTokenEntries({ ROSTER_TOKENS: '' })).toBeNull();
    expect(readTokenEntries({})).toBeNull();
  });

  it('refuses a value made only of separators', () => {
    expect(() => buildAuthSetup({ ROSTER_TOKENS: ' , ,' })).toThrow(/contains no entries/);
  });

  it('refuses the whole boot when one entry is malformed', () => {
    // Skipping the bad entry would start cleanly with one person locked out
    // and nothing to say why.
    expect(() => buildAuthSetup({ ROSTER_TOKENS: `${TOKENS},carol:sha256:nope` })).toThrow(
      /ROSTER_TOKENS entry 3/,
    );
  });
});

describe('the token resolver that gets built is the configured one', () => {
  it('resolves a configured token to that person`s owner id', async () => {
    const { resolver } = buildAuthSetup(tokenEnv());
    expect(await resolver.resolve({ authorization: `Bearer ${aliceToken}` })).toBe(
      ownerIdForName('alice'),
    );
  });

  it('reports refusals through onReject, without the credential', async () => {
    const reasons: string[] = [];
    const { resolver } = buildAuthSetup(tokenEnv(), { onReject: (r) => reasons.push(r) });
    await resolver.resolve({ authorization: `Bearer ${generateToken()}` }).catch(() => undefined);
    expect(reasons).toEqual(['unknown']);
  });
});

describe('the startup log', () => {
  it('says who can sign in', () => {
    const { notes } = buildAuthSetup(tokenEnv());
    expect(notes.join(' ')).toMatch(/API tokens — 2 configured \(alice, bob\)/);
  });

  it('never contains a token or a hash', () => {
    const { notes } = buildAuthSetup(tokenEnv());
    const text = notes.join('\n');
    expect(text).not.toContain(aliceToken);
    expect(text).not.toMatch(/[0-9a-f]{64}/);
    expect(text).not.toContain('sha256');
  });

  it('says plainly when dev mode is on', () => {
    const { notes } = buildAuthSetup({ ROSTER_ALLOW_DEV_OWNER: '1' });
    expect(notes.join(' ')).toMatch(/DEV MODE/);
  });
});

describe('API tokens are refused over plain http', () => {
  it('refuses a public http URL', () => {
    expect(() => buildAuthSetup(tokenEnv({ ROSTER_PUBLIC_URL: 'http://roster.example' }))).toThrow(
      /is not https/,
    );
  });

  it('refuses a private-network http address too', () => {
    // A LAN is still a network: the token crosses it readable by anything on
    // the path.
    expect(() => assertTokenTransportSafe({ ROSTER_PUBLIC_URL: 'http://10.0.0.5:8080' })).toThrow(
      /is not https/,
    );
  });

  it('accepts https', () => {
    expect(() =>
      buildAuthSetup(tokenEnv({ ROSTER_PUBLIC_URL: 'https://roster.example' })),
    ).not.toThrow();
  });

  it.each(['http://localhost:8080', 'http://127.0.0.1:8080', 'http://[::1]:8080'])(
    'accepts %s — nothing leaves the machine',
    (url) => {
      expect(() => assertTokenTransportSafe({ ROSTER_PUBLIC_URL: url })).not.toThrow();
    },
  );

  it('refuses http on 0.0.0.0 — bind-all is not loopback', () => {
    // A URL naming 0.0.0.0 is evidence of a container or LAN deployment: the
    // listener is reachable at the machine's real addresses.
    expect(() => assertTokenTransportSafe({ ROSTER_PUBLIC_URL: 'http://0.0.0.0:8080' })).toThrow(
      /is not https/,
    );
  });

  it('refuses a URL it cannot parse rather than assuming it is fine', () => {
    expect(() => assertTokenTransportSafe({ ROSTER_PUBLIC_URL: 'roster.example' })).toThrow(
      /not a valid absolute URL/,
    );
  });

  it('accepts no URL at all, which is a laptop install', () => {
    expect(() => assertTokenTransportSafe({})).not.toThrow();
    expect(() => buildAuthSetup(tokenEnv())).not.toThrow();
  });
});

describe('dev mode is refused anywhere it could be reached', () => {
  it('refuses under NODE_ENV=production', () => {
    expect(() => assertDevModeSafe({ NODE_ENV: 'production' })).toThrow(/NODE_ENV=production/);
  });

  it('refuses when the advertised public URL is not loopback', () => {
    expect(() => assertDevModeSafe({ ROSTER_PUBLIC_URL: 'https://roster.example' })).toThrow(
      /not a loopback address/,
    );
  });

  it('points the operator at API tokens instead', () => {
    expect(() => assertDevModeSafe({ ROSTER_PUBLIC_URL: 'https://roster.example' })).toThrow(
      /ROSTER_TOKENS/,
    );
  });

  it('allows loopback URLs, which is the whole point of dev mode', () => {
    expect(() => assertDevModeSafe({ ROSTER_PUBLIC_URL: 'http://localhost:8080' })).not.toThrow();
    expect(() => assertDevModeSafe({ ROSTER_PUBLIC_URL: 'http://127.0.0.1:8080' })).not.toThrow();
  });

  it('does NOT refuse merely because a real KMS key is configured', () => {
    // Verifying the KMS path locally is routine. A gate that fired here would
    // teach people to route around this function.
    expect(() =>
      assertDevModeSafe({ ROSTER_KMS_KEY: 'projects/p/locations/l/k/r/c/k' }),
    ).not.toThrow();
  });

  it('treats an unparseable URL as public rather than as local', () => {
    // Failing to recognise a public URL is the expensive direction to err in.
    expect(looksPubliclyReachable('not a url')).toBe(true);
    expect(looksPubliclyReachable('http://127.0.0.1:8080')).toBe(false);
  });

  it('treats 0.0.0.0 as public — it is the bind-every-interface address', () => {
    // Counting it as loopback would disarm this gate in exactly the setting
    // (Docker) where dev mode leaks most easily.
    expect(looksPubliclyReachable('http://0.0.0.0:8080')).toBe(true);
    expect(() => assertDevModeSafe({ ROSTER_PUBLIC_URL: 'http://0.0.0.0:8080' })).toThrow(
      /not a loopback/,
    );
  });

  it('refuses the whole boot, not just the check, in a public dev deployment', () => {
    expect(() =>
      buildAuthSetup({ ROSTER_ALLOW_DEV_OWNER: '1', ROSTER_PUBLIC_URL: 'https://roster.example' }),
    ).toThrow(/credential vault/);
  });
});

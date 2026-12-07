/**
 * Which authentication runs, and every configuration that must not run at all.
 *
 * The mistakes guarded here are the quiet ones. A gateway that is wide open, or
 * one that turns everybody away, starts just as cleanly as a correct one and
 * passes the same health check. So each ambiguous configuration has a test
 * asserting that it REFUSES TO START — not that it warns, and not that it picks
 * a sensible-looking default.
 */

import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemoryPasskeyStore } from '@roster/db';
import {
  assertDevModeSafe,
  assertTokenTransportSafe,
  buildAuthSetup,
  looksPubliclyReachable,
  readSignInSettings,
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
      /ROSTER_ALLOW_DEV_OWNER=1 and API tokens \(ROSTER_TOKENS or ROSTER_TOKEN\)/,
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

describe('sign-in from the Claude apps', () => {
  const SIGN_IN_KEY = randomBytes(32).toString('base64');
  const signInEnv = (extra: Env = {}): Env =>
    tokenEnv({
      ROSTER_SIGN_IN_KEY: SIGN_IN_KEY,
      ROSTER_PUBLIC_URL: 'https://roster.example.com',
      ...extra,
    });

  it('is off unless a key is set', () => {
    const setup = buildAuthSetup(tokenEnv({ ROSTER_PUBLIC_URL: 'https://roster.example.com' }));
    expect(setup.resolver.kind).toBe('token');
    expect(setup.signIn).toBeUndefined();
    expect(readSignInSettings(tokenEnv())).toBeNull();
  });

  it('treats a blank key as unset, as a template has before anyone fills it in', () => {
    expect(buildAuthSetup(tokenEnv({ ROSTER_SIGN_IN_KEY: '  ' })).signIn).toBeUndefined();
  });

  it('is on with a key, API tokens and a public https address', () => {
    const setup = buildAuthSetup(signInEnv());
    expect(setup.resolver.kind).toBe('sign-in');
    expect(setup.signIn?.resource).toBe('https://roster.example.com/mcp');
    expect(setup.signIn?.issuer).toBe('https://roster.example.com/');
  });

  it('makes passkeys bound to the public address, and only with sign-in', () => {
    const passkeys = buildAuthSetup(signInEnv()).makePasskeys?.(new InMemoryPasskeyStore());
    expect(passkeys?.rpID).toBe('roster.example.com');
    expect(passkeys?.publicOrigin).toBe('https://roster.example.com');
    expect(buildAuthSetup(tokenEnv()).makePasskeys).toBeUndefined();
  });

  it('accepts the public address written with a trailing slash', () => {
    const setup = buildAuthSetup(signInEnv({ ROSTER_PUBLIC_URL: 'https://roster.example.com/' }));
    expect(setup.signIn?.resource).toBe('https://roster.example.com/mcp');
  });

  it('says in the startup log which address to add in the app', () => {
    expect(buildAuthSetup(signInEnv()).notes.join('\n')).toContain(
      'The address to add in the app is https://roster.example.com/mcp.',
    );
  });

  it('lets the same person in with the API token and with a sign-in, as one owner', async () => {
    // The resolver and the sign-in must be built from the same entries, or a
    // person who signed in would be a different owner from themselves.
    const setup = buildAuthSetup(signInEnv());
    expect(await setup.resolver.resolve({ authorization: `Bearer ${aliceToken}` })).toBe(
      ownerIdForName('alice'),
    );
  });

  it('refuses to start in dev mode, where there is no token to sign in with', () => {
    expect(() =>
      buildAuthSetup({ ROSTER_ALLOW_DEV_OWNER: '1', ROSTER_SIGN_IN_KEY: SIGN_IN_KEY }),
    ).toThrow(/ROSTER_ALLOW_DEV_OWNER=1 and ROSTER_SIGN_IN_KEY are both set.*Refusing to start/);
  });

  it('refuses to start without a public address', () => {
    expect(() => buildAuthSetup(signInEnv({ ROSTER_PUBLIC_URL: undefined }))).toThrow(
      /ROSTER_PUBLIC_URL is not set.*Refusing to start/,
    );
  });

  it('refuses to start on a laptop address, which Claude’s apps cannot reach', () => {
    expect(() => buildAuthSetup(signInEnv({ ROSTER_PUBLIC_URL: 'http://127.0.0.1:8080' }))).toThrow(
      /public https address/,
    );
  });

  it('refuses to start when the public address has a path', () => {
    // The documents an app looks for live at fixed places under the host, so a
    // Roster served under a path could be found by nobody.
    expect(() =>
      buildAuthSetup(signInEnv({ ROSTER_PUBLIC_URL: 'https://example.com/roster' })),
    ).toThrow(/with no path/);
  });

  it('refuses a key that is not 32 bytes, without repeating it', () => {
    const short = randomBytes(16).toString('base64');
    const refusal = (() => {
      try {
        buildAuthSetup(signInEnv({ ROSTER_SIGN_IN_KEY: short }));
        return '';
      } catch (err) {
        return (err as Error).message;
      }
    })();
    expect(refusal).toMatch(/not a base64-encoded 32-byte key.*Refusing to start/);
    expect(refusal).not.toContain(short);
  });

  it('refuses the vault key used a second time as the sign-in key', () => {
    expect(() => buildAuthSetup(signInEnv({ ROSTER_MASTER_KEY: SIGN_IN_KEY }))).toThrow(
      /same value as ROSTER_MASTER_KEY/,
    );
  });

  it('refuses the vault key even when it is written differently', () => {
    const bytes = Buffer.from(SIGN_IN_KEY, 'base64');
    for (const spelling of [SIGN_IN_KEY.replace(/=+$/, ''), bytes.toString('base64url')]) {
      expect(() => buildAuthSetup(signInEnv({ ROSTER_MASTER_KEY: spelling }))).toThrow(
        /same value as ROSTER_MASTER_KEY/,
      );
    }
  });

  it('still refuses plain http for API tokens before it looks at sign-in', () => {
    expect(() =>
      buildAuthSetup(signInEnv({ ROSTER_PUBLIC_URL: 'http://roster.example.com' })),
    ).toThrow(/is not https/);
  });
});

describe('one token in plain form (ROSTER_TOKEN), for deploy templates', () => {
  // What a Railway template generates: rst_ plus 43 characters of base64url.
  const plain = generateToken();

  it('signs in as "me" when no name is given', async () => {
    const { resolver } = buildAuthSetup({ ROSTER_TOKEN: plain });
    expect(await resolver.resolve({ authorization: `Bearer ${plain}` })).toBe(ownerIdForName('me'));
  });

  it('signs in under ROSTER_TOKEN_NAME when it is set', async () => {
    const { resolver } = buildAuthSetup({ ROSTER_TOKEN: plain, ROSTER_TOKEN_NAME: 'sam' });
    expect(await resolver.resolve({ authorization: `Bearer ${plain}` })).toBe(
      ownerIdForName('sam'),
    );
  });

  it('works next to ROSTER_TOKENS, and both kinds of token sign in', async () => {
    const { resolver, notes } = buildAuthSetup(tokenEnv({ ROSTER_TOKEN: plain }));
    expect(await resolver.resolve({ authorization: `Bearer ${plain}` })).toBe(ownerIdForName('me'));
    expect(await resolver.resolve({ authorization: `Bearer ${aliceToken}` })).toBe(
      ownerIdForName('alice'),
    );
    expect(notes.join(' ')).toMatch(/3 configured \(alice, bob, me\)/);
  });

  it('says in the startup log that a token is held in plain form, without the token', () => {
    const { notes } = buildAuthSetup({ ROSTER_TOKEN: plain });
    const text = notes.join('\n');
    expect(text).toMatch(/ROSTER_TOKEN holds a token in plain form/);
    expect(text).not.toContain(plain);
  });

  it('refuses a value that is not a generated token, without repeating it', () => {
    // A hand-typed password must not become a credential, and a startup error
    // is a log line.
    for (const value of ['hunter2', `rst_${'a'.repeat(42)}`, `${plain}x`]) {
      let message = '';
      try {
        buildAuthSetup({ ROSTER_TOKEN: value });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/ROSTER_TOKEN is not a Roster token/);
      expect(message).not.toContain(value);
    }
  });

  it('refuses an invalid name', () => {
    expect(() => buildAuthSetup({ ROSTER_TOKEN: plain, ROSTER_TOKEN_NAME: 'Sam' })).toThrow(
      /ROSTER_TOKEN_NAME is not a valid name/,
    );
  });

  it('refuses a name ROSTER_TOKENS already uses', () => {
    expect(() =>
      buildAuthSetup(tokenEnv({ ROSTER_TOKEN: plain, ROSTER_TOKEN_NAME: 'alice' })),
    ).toThrow(/ROSTER_TOKENS lists that name too/);
  });

  it('refuses the same token as an entry in ROSTER_TOKENS', () => {
    // Two names on one token would let one person act as another.
    expect(() => buildAuthSetup(tokenEnv({ ROSTER_TOKEN: aliceToken }))).toThrow(
      /same token as an entry in ROSTER_TOKENS/,
    );
  });

  it('is refused together with dev mode, like ROSTER_TOKENS', () => {
    expect(() => buildAuthSetup({ ROSTER_TOKEN: plain, ROSTER_ALLOW_DEV_OWNER: '1' })).toThrow(
      /Refusing to start/,
    );
  });

  it('is refused over plain http to a public address, like ROSTER_TOKENS', () => {
    expect(() =>
      buildAuthSetup({ ROSTER_TOKEN: plain, ROSTER_PUBLIC_URL: 'http://roster.example.com' }),
    ).toThrow(/unencrypted/);
  });

  it('still counts as not configured when blank', () => {
    expect(readTokenEntries({ ROSTER_TOKEN: '  ' })).toBeNull();
  });
});

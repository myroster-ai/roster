/**
 * API tokens.
 *
 * The property under test throughout is the same one: the only way to be
 * somebody is to hold their token. Every other route to an owner id — a header,
 * a hash copied from the configuration, a weak secret an operator listed by
 * hand — has a test here showing it does not work.
 */

import { describe, expect, it } from 'vitest';
import { scanForSecrets } from '@roster/redaction';
import { UnauthenticatedError } from '../src/auth';
import {
  TOKEN_PREFIX,
  TokenOwnerResolver,
  formatTokenEntry,
  generateToken,
  hashToken,
  isValidTokenName,
  ownerIdForName,
  parseTokenEntries,
  type TokenRefusal,
} from '../src/token-auth';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function resolverFor(names: string[]) {
  const tokens = Object.fromEntries(names.map((name) => [name, generateToken()]));
  const entries = parseTokenEntries(
    names.map((name) => formatTokenEntry(name, tokens[name] as string)).join(','),
  );
  const refusals: TokenRefusal[] = [];
  const resolver = new TokenOwnerResolver({ entries, onReject: (r) => refusals.push(r) });
  return { resolver, tokens, refusals };
}

/** Resolve and return the challenge, failing loudly if the caller was ACCEPTED. */
async function challengeFor(
  resolver: TokenOwnerResolver,
  headers: Record<string, string | undefined>,
) {
  try {
    const owner = await resolver.resolve(headers);
    throw new Error(`ACCEPTED as owner "${owner}" — expected a refusal`);
  } catch (err) {
    expect(err).toBeInstanceOf(UnauthenticatedError);
    return (err as UnauthenticatedError).challenge;
  }
}

describe('generating a token', () => {
  it('produces the documented shape', () => {
    expect(generateToken()).toMatch(/^rst_[A-Za-z0-9_-]{43}$/);
    expect(generateToken().startsWith(TOKEN_PREFIX)).toBe(true);
  });

  it('never produces the same token twice', () => {
    const seen = new Set(Array.from({ length: 200 }, () => generateToken()));
    expect(seen.size).toBe(200);
  });

  it('is recognised by redaction, so a token in a log line is removed', () => {
    // The gateway logs through redactSecrets. A token that reached a message —
    // an error echoing a header, say — must not survive it.
    const token = generateToken();
    const hits = scanForSecrets(`request failed for Authorization: ${token}`);
    expect(hits.length).toBeGreaterThan(0);
  });
});

describe('the owner id for a name', () => {
  it('is a version-8 uuid, which is what the owner_id column needs', () => {
    expect(ownerIdForName('alice')).toMatch(UUID);
  });

  it('is the same on every call', () => {
    expect(ownerIdForName('alice')).toBe(ownerIdForName('alice'));
  });

  it('differs between names', () => {
    expect(ownerIdForName('alice')).not.toBe(ownerIdForName('bob'));
  });

  it('is PINNED — changing these values orphans every existing account', () => {
    // These are not examples. Owner ids are stored on every connected account,
    // and are derived from the name on every start; if the derivation changes,
    // each person signs in as a brand-new owner with no accounts, and nothing
    // reports an error. If this test fails, the change is wrong — do not
    // update the expected values.
    expect(ownerIdForName('alice')).toBe('8f26d71c-c2d1-8541-b1d1-b2ac59bfa521');
    expect(ownerIdForName('bob')).toBe('2b0946c5-81a9-857a-a462-c1d0f454b5c6');
    expect(ownerIdForName('ci.deploy-bot_1')).toBe('d47814d8-35b1-8ffa-897e-4422c3f9c70f');
  });
});

describe('parsing ROSTER_TOKENS', () => {
  const token = generateToken();
  const entry = formatTokenEntry('alice', token);

  it('reads one entry', () => {
    const [parsed] = parseTokenEntries(entry);
    expect(parsed?.name).toBe('alice');
    expect(parsed?.hash.toString('hex')).toBe(hashToken(token));
    expect(parsed?.ownerId).toBe(ownerIdForName('alice'));
  });

  it('accepts commas, spaces and newlines between entries', () => {
    const bob = formatTokenEntry('bob', generateToken());
    const carol = formatTokenEntry('carol', generateToken());
    const parsed = parseTokenEntries(`${entry}, ${bob}\n  ${carol},\n`);
    expect(parsed.map((e) => e.name)).toEqual(['alice', 'bob', 'carol']);
  });

  it('refuses a TOKEN pasted where the hash belongs, without repeating it', () => {
    // The commonest mistake, and the one that must not be made worse: a
    // startup error that echoed the value would write a live credential to the
    // log of the server it protects.
    let message = '';
    try {
      parseTokenEntries(`alice:sha256:${token}`);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('contains a TOKEN');
    expect(message).not.toContain(token);
    expect(message).not.toContain(token.slice(4));
  });

  it('refuses a malformed hash without repeating it', () => {
    let message = '';
    try {
      parseTokenEntries('alice:sha256:hunter2-is-not-a-hash');
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('SHA-256');
    expect(message).not.toContain('hunter2');
  });

  it.each([
    ['no hash algorithm', `alice:${hashToken(token)}`],
    ['an extra field', `alice:sha256:${hashToken(token)}:extra`],
    ['an empty name', `:sha256:${hashToken(token)}`],
    ['an uppercase name', `Alice:sha256:${hashToken(token)}`],
    ['a name with a slash', `team/alice:sha256:${hashToken(token)}`],
    ['another hash algorithm', `alice:md5:${hashToken(token)}`],
    ['an uppercase hash', `alice:sha256:${hashToken(token).toUpperCase()}`],
    ['a short hash', `alice:sha256:${hashToken(token).slice(0, 40)}`],
  ])('refuses %s', (_label, raw) => {
    expect(() => parseTokenEntries(raw)).toThrow(/ROSTER_TOKENS entry 1/);
  });

  it('refuses the same name twice', () => {
    const second = formatTokenEntry('alice', generateToken());
    expect(() => parseTokenEntries(`${entry},${second}`)).toThrow(/more than once/);
  });

  it('refuses two names sharing one token', () => {
    // Otherwise "who is calling" would depend on entry order, and one person's
    // token would act as another person.
    const shared = `bob:sha256:${hashToken(token)}`;
    expect(() => parseTokenEntries(`${entry},${shared}`)).toThrow(/reuses the token/);
  });

  it('names the failing entry by position', () => {
    const bad = 'bob:sha256:nope';
    expect(() => parseTokenEntries(`${entry},${bad}`)).toThrow(/ROSTER_TOKENS entry 2/);
  });
});

describe('token names', () => {
  it.each(['alice', 'a', 'ci-bot', 'team.alice', 'user_1', '9lives'])('accepts %s', (name) => {
    expect(isValidTokenName(name)).toBe(true);
  });

  it.each(['', 'Alice', '-alice', '.alice', 'al ice', 'alice:1', 'a'.repeat(65), 'ålice'])(
    'refuses %j',
    (name) => {
      expect(isValidTokenName(name)).toBe(false);
    },
  );
});

describe('resolving a caller', () => {
  it('resolves each token to its own owner', async () => {
    const { resolver, tokens } = resolverFor(['alice', 'bob']);
    const alice = await resolver.resolve({ authorization: `Bearer ${tokens.alice}` });
    const bob = await resolver.resolve({ authorization: `Bearer ${tokens.bob}` });
    expect(alice).toBe(ownerIdForName('alice'));
    expect(bob).toBe(ownerIdForName('bob'));
    expect(alice).not.toBe(bob);
  });

  it('finds an entry wherever it sits in the list', async () => {
    const names = ['a', 'b', 'c', 'd', 'e'];
    const { resolver, tokens } = resolverFor(names);
    for (const name of names) {
      expect(await resolver.resolve({ authorization: `Bearer ${tokens[name]}` })).toBe(
        ownerIdForName(name),
      );
    }
  });

  it('accepts a lowercase "bearer" scheme (RFC 7235 §2.1)', async () => {
    const { resolver, tokens } = resolverFor(['alice']);
    expect(await resolver.resolve({ authorization: `bearer ${tokens.alice}` })).toBe(
      ownerIdForName('alice'),
    );
  });

  it('names the person an owner id belongs to, and no one for an unknown id', () => {
    const { resolver } = resolverFor(['alice', 'bob']);
    expect(resolver.nameFor(ownerIdForName('bob'))).toBe('bob');
    expect(resolver.nameFor(ownerIdForName('carol'))).toBeUndefined();
  });

  it('reports itself as the token resolver', () => {
    expect(resolverFor(['alice']).resolver.kind).toBe('token');
  });

  it('refuses to exist with no entries, rather than refuse everyone quietly', () => {
    expect(() => new TokenOwnerResolver({ entries: [] })).toThrow(/at least one/);
  });
});

describe('everything that is not a configured token is refused', () => {
  it('challenges without an error code when nothing was presented', async () => {
    const { resolver, refusals } = resolverFor(['alice']);
    expect(await challengeFor(resolver, {})).toEqual({});
    // Nothing was presented, so there is nothing to report as rejected.
    expect(refusals).toEqual([]);
  });

  it('ignores x-roster-owner entirely', async () => {
    const { resolver } = resolverFor(['alice']);
    const challenge = await challengeFor(resolver, { 'x-roster-owner': ownerIdForName('alice') });
    expect(challenge).toEqual({});
  });

  it('does not let x-roster-owner change who a valid token is', async () => {
    const { resolver, tokens } = resolverFor(['alice', 'bob']);
    const owner = await resolver.resolve({
      authorization: `Bearer ${tokens.alice}`,
      'x-roster-owner': ownerIdForName('bob'),
    });
    expect(owner).toBe(ownerIdForName('alice'));
  });

  it('refuses a well-formed token nobody configured', async () => {
    const { resolver, refusals } = resolverFor(['alice']);
    const challenge = await challengeFor(resolver, {
      authorization: `Bearer ${generateToken()}`,
    });
    expect(challenge.error).toBe('invalid_token');
    expect(refusals).toEqual(['unknown']);
  });

  it('refuses the HASH from the configuration presented as a token', async () => {
    // The whole point of storing hashes: reading ROSTER_TOKENS must not be
    // enough to sign in.
    const { resolver, tokens, refusals } = resolverFor(['alice']);
    const challenge = await challengeFor(resolver, {
      authorization: `Bearer ${hashToken(tokens.alice as string)}`,
    });
    expect(challenge.error).toBe('invalid_token');
    expect(refusals).toEqual(['malformed']);
  });

  it('refuses a hand-picked secret even when its hash IS configured', async () => {
    // An operator can hash anything and list it. Only generated tokens are
    // accepted, so a weak secret cannot become the key to the vault.
    const weak = 'correct-horse-battery-staple';
    const entries = parseTokenEntries(`alice:sha256:${hashToken(weak)}`);
    const refusals: TokenRefusal[] = [];
    const resolver = new TokenOwnerResolver({ entries, onReject: (r) => refusals.push(r) });
    const challenge = await challengeFor(resolver, { authorization: `Bearer ${weak}` });
    expect(challenge.error).toBe('invalid_token');
    expect(refusals).toEqual(['malformed']);
  });

  it.each([
    ['one character changed', (t: string) => t.slice(0, -1) + (t.endsWith('A') ? 'B' : 'A')],
    ['one character short', (t: string) => t.slice(0, -1)],
    ['one character long', (t: string) => `${t}A`],
    ['the prefix removed', (t: string) => t.slice(TOKEN_PREFIX.length)],
    ['surrounding text', (t: string) => `x${t}`],
  ])('refuses a real token with %s', async (_label, mangle) => {
    const { resolver, tokens } = resolverFor(['alice']);
    const challenge = await challengeFor(resolver, {
      authorization: `Bearer ${mangle(tokens.alice as string)}`,
    });
    expect(challenge.error).toBe('invalid_token');
  });

  it('refuses another scheme carrying a valid token', async () => {
    const { resolver, tokens } = resolverFor(['alice']);
    const challenge = await challengeFor(resolver, { authorization: `Basic ${tokens.alice}` });
    expect(challenge).toEqual({});
  });

  it('never puts the presented credential in the error', async () => {
    const { resolver } = resolverFor(['alice']);
    const stranger = generateToken();
    try {
      await resolver.resolve({ authorization: `Bearer ${stranger}` });
    } catch (err) {
      const text = `${(err as Error).message} ${JSON.stringify((err as UnauthenticatedError).challenge)}`;
      expect(text).not.toContain(stranger);
      expect(text).not.toContain(stranger.slice(4, 20));
    }
  });
});

describe('rotating and revoking', () => {
  it('keeps the same owner when a name gets a new token', async () => {
    const before = resolverFor(['alice']);
    const after = resolverFor(['alice']);
    expect(before.tokens.alice).not.toBe(after.tokens.alice);
    expect(await before.resolver.resolve({ authorization: `Bearer ${before.tokens.alice}` })).toBe(
      await after.resolver.resolve({ authorization: `Bearer ${after.tokens.alice}` }),
    );
  });

  it('stops accepting the old token once the entry is replaced', async () => {
    const before = resolverFor(['alice']);
    const after = resolverFor(['alice']);
    const challenge = await challengeFor(after.resolver, {
      authorization: `Bearer ${before.tokens.alice}`,
    });
    expect(challenge.error).toBe('invalid_token');
  });

  it('locks a person out when their entry is removed', async () => {
    const both = resolverFor(['alice', 'bob']);
    const entries = parseTokenEntries(formatTokenEntry('alice', both.tokens.alice as string));
    const onlyAlice = new TokenOwnerResolver({ entries });
    const challenge = await challengeFor(onlyAlice, {
      authorization: `Bearer ${both.tokens.bob}`,
    });
    expect(challenge.error).toBe('invalid_token');
  });
});

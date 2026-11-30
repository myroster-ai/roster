/**
 * Browser sign-in: what a person holding an API token can obtain with it, and
 * everything that must be refused.
 *
 * The clock is injected, so "an hour later" and "ninety days later" are exact
 * and instant. The HTTP wiring has its own file (sign-in-http.test.ts); this
 * one is about the decisions.
 */

import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { UnauthenticatedError } from '../src/auth';
import {
  ACCESS_TOKEN_SECONDS,
  BrowserSignIn,
  CHATGPT,
  CHATGPT_RETURN_ADDRESS,
  CLAUDE_APPS,
  CLAUDE_RETURN_ADDRESS,
  CODE_TTL_MS,
  MAX_STATE_LENGTH,
  PAGE_TTL_MS,
  SIGN_IN_DAYS,
  SignInOwnerResolver,
  isLoopbackAddress,
  returnLabel,
} from '../src/sign-in';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  TokenOwnerResolver,
  formatTokenEntry,
  generateToken,
  ownerIdForName,
  parseTokenEntries,
} from '../src/token-auth';

const ISSUER = 'https://roster.example.com/';
const RESOURCE = 'https://roster.example.com/mcp';
const DAY_MS = 24 * 60 * 60 * 1000;

const aliceToken = generateToken();
const bobToken = generateToken();
const KEY = randomBytes(32);

function entriesFor(tokens: Record<string, string>) {
  return parseTokenEntries(
    Object.entries(tokens)
      .map(([name, token]) => formatTokenEntry(name, token))
      .join(','),
  );
}

const ENTRIES = entriesFor({ alice: aliceToken, bob: bobToken });

/** A Roster with a clock the test moves and a record of what it logged. */
function roster(overrides: Partial<ConstructorParameters<typeof BrowserSignIn>[0]> = {}) {
  const clock = { now: Date.UTC(2026, 10, 29, 12, 0, 0) };
  const events: string[] = [];
  const signIn = new BrowserSignIn({
    issuer: ISSUER,
    resource: RESOURCE,
    key: KEY,
    entries: ENTRIES,
    now: () => clock.now,
    onEvent: (line) => events.push(line),
    ...overrides,
  });
  return { signIn, clock, events };
}

const REQUEST = {
  clientId: CLAUDE_APPS.client_id,
  returnAddress: CLAUDE_RETURN_ADDRESS,
  codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  state: 'state-from-the-app',
};

/** Open a page, submit a token, and return the code the app would receive. */
async function codeFor(signIn: BrowserSignIn, token: string): Promise<string> {
  const result = await signIn.submit(await signIn.begin(REQUEST), token);
  if (result.kind !== 'signed-in') throw new Error(`expected to be signed in, got ${result.kind}`);
  return new URL(result.redirectTo).searchParams.get('code') as string;
}

/** Where a submitted page sends the browser. Throws if it sends it nowhere. */
function redirectOf(result: Awaited<ReturnType<BrowserSignIn['submit']>>): URL {
  if (result.kind !== 'signed-in') throw new Error(`expected to be signed in, got ${result.kind}`);
  return new URL(result.redirectTo);
}

/** The whole sign-in, as the app sees it: from a token on the page to tokens in hand. */
async function signInAs(signIn: BrowserSignIn, token: string) {
  const code = await codeFor(signIn, token);
  signIn.challengeFor(CLAUDE_APPS.client_id, code);
  const tokens = await signIn.redeem(CLAUDE_APPS.client_id, code);
  return { access: tokens.access_token, refresh: tokens.refresh_token as string, tokens };
}

describe('which apps can sign people in', () => {
  it('knows Claude and ChatGPT, each with its one return address and no secret', () => {
    const { signIn } = roster();
    expect(signIn.clientsStore.getClient('claude')).toMatchObject({
      redirect_uris: [CLAUDE_RETURN_ADDRESS],
      token_endpoint_auth_method: 'none',
    });
    expect(signIn.clientsStore.getClient('chatgpt')).toMatchObject({
      redirect_uris: [CHATGPT_RETURN_ADDRESS],
      token_endpoint_auth_method: 'none',
    });
  });

  it('gives an app that returns to ChatGPT the ChatGPT client', () => {
    const { signIn } = roster();
    expect(
      signIn.clientsStore.registerClient?.({ redirect_uris: [CHATGPT_RETURN_ADDRESS] }),
    ).toEqual(CHATGPT);
  });

  it('refuses ChatGPT’s per-connector return address, which no fixed list can hold', () => {
    // ChatGPT sends this kind of address to a server that does not name itself
    // in the answer. Roster names itself, so it should never be asked; if it
    // is, the sign-in must stop here rather than send a code there.
    const { signIn } = roster();
    expect(() =>
      signIn.clientsStore.registerClient?.({
        redirect_uris: ['https://chatgpt.com/connector/oauth/abc123'],
      }),
    ).toThrow(InvalidClientMetadataError);
  });

  it('does not know any other app', () => {
    const { signIn } = roster();
    expect(signIn.clientsStore.getClient('some-other-app')).toBeUndefined();
  });

  it('gives an app that returns to Claude the one fixed client, every time', () => {
    // Claude registers again on each new connection. Two registrations must be
    // the same client, or Roster would have to keep a list that only grows.
    const { signIn } = roster();
    const register = () =>
      signIn.clientsStore.registerClient?.({ redirect_uris: [CLAUDE_RETURN_ADDRESS] });
    expect(register()).toEqual(CLAUDE_APPS);
    expect(register()).toEqual(CLAUDE_APPS);
  });

  it('refuses to register an app that returns anywhere else', () => {
    const { signIn, events } = roster();
    expect(() =>
      signIn.clientsStore.registerClient?.({
        redirect_uris: ['https://attacker.example/callback'],
      }),
    ).toThrow(InvalidClientMetadataError);
    expect(events.join('\n')).toContain('attacker.example');
  });

  it('cannot be made to add an address by listing it next to Claude', () => {
    const { signIn } = roster();
    const registered = signIn.clientsStore.registerClient?.({
      redirect_uris: [CLAUDE_RETURN_ADDRESS, 'https://attacker.example/callback'],
    });
    expect((registered as typeof CLAUDE_APPS).redirect_uris).toEqual([CLAUDE_RETURN_ADDRESS]);
  });
});

describe('a desktop app, which is sent back to this computer', () => {
  /** What Codex sends, word for word apart from the port. */
  const CODEX = {
    client_name: 'Codex',
    redirect_uris: ['http://127.0.0.1:53140/callback'],
    token_endpoint_auth_method: 'none',
    application_type: 'native',
    scope: 'offline_access',
  };
  const register = (signIn: BrowserSignIn, asked: Record<string, unknown>) =>
    signIn.clientsStore.registerClient?.(
      asked as unknown as Parameters<
        NonNullable<BrowserSignIn['clientsStore']['registerClient']>
      >[0],
    ) as OAuthClientInformationFull;

  it('is registered with its name and addresses, and no secret', () => {
    const { signIn, events } = roster();
    const client = register(signIn, CODEX);
    expect(client).toMatchObject({
      client_name: 'Codex',
      redirect_uris: CODEX.redirect_uris,
      token_endpoint_auth_method: 'none',
    });
    expect(client.client_secret).toBeUndefined();
    expect(client.client_id).toMatch(/^desktop\./);
    expect(events).toContain('sign-in: registered Codex, a desktop app on this computer');
  });

  it('is known again from its id alone, so nothing has to be stored', async () => {
    const { signIn } = roster();
    const client = register(signIn, CODEX);
    expect(await signIn.clientsStore.getClient(client.client_id)).toEqual(client);
  });

  it('accepts the loopback names editors use, with or without a port', () => {
    const { signIn } = roster();
    for (const address of [
      'http://localhost:33418/',
      'http://[::1]:9000/cb',
      'http://127.0.0.1/callback',
    ]) {
      expect(register(signIn, { redirect_uris: [address] }).redirect_uris, address).toEqual([
        address,
      ]);
    }
  });

  it('refuses any address that is not on this computer, even next to one that is', () => {
    const { signIn } = roster();
    for (const addresses of [
      ['http://attacker.example:53140/callback'],
      ['http://127.0.0.1.attacker.example/callback'],
      ['https://127.0.0.1:53140/callback'],
      ['http://user@127.0.0.1:53140/callback'],
      ['http://127.0.0.1:53140/callback#fragment'],
      ['http://127.0.0.1:53140/callback', 'https://attacker.example/callback'],
      [`http://127.0.0.1:53140/${'a'.repeat(600)}`],
      Array.from({ length: 6 }, (_, i) => `http://127.0.0.1:${5000 + i}/`),
      [],
    ]) {
      expect(() => register(signIn, { redirect_uris: addresses }), addresses.join(' ')).toThrow(
        InvalidClientMetadataError,
      );
    }
  });

  it('does not know an id that was edited, or signed by another Roster', async () => {
    const { signIn } = roster();
    const { client_id } = register(signIn, CODEX);
    const [prefix, body, mac] = client_id.split('.');
    const edited = Buffer.from(
      JSON.stringify({ n: 'Codex', r: ['http://127.0.0.1:1/callback'] }),
    ).toString('base64url');
    expect(await signIn.clientsStore.getClient(`${prefix}.${edited}.${mac}`)).toBeUndefined();
    expect(await signIn.clientsStore.getClient(`${prefix}.${body}.${mac}x`)).toBeUndefined();
    expect(await signIn.clientsStore.getClient(`${prefix}.${body}`)).toBeUndefined();
    const other = roster({ key: randomBytes(32) }).signIn;
    expect(await other.clientsStore.getClient(client_id)).toBeUndefined();
  });

  it('keeps the name it gives itself to one short line', () => {
    const { signIn } = roster();
    expect(
      register(signIn, { ...CODEX, client_name: 'Evil\nApp\u0000 ' + 'x'.repeat(100) }).client_name,
    ).toBe(`Evil App ${'x'.repeat(31)}…`);
    expect(register(signIn, { redirect_uris: CODEX.redirect_uris }).client_name).toBe(
      'A desktop app',
    );
  });

  it('signs in and is sent its code on this computer, and only it can trade the code', async () => {
    const { signIn, events } = roster();
    const client = register(signIn, CODEX);
    const page = await signIn.begin({
      ...REQUEST,
      clientId: client.client_id,
      returnAddress: CODEX.redirect_uris[0] as string,
    });
    expect(await signIn.returnsTo(page)).toBe('an app on this computer');
    const to = redirectOf(await signIn.submit(page, aliceToken));
    expect(`${to.origin}${to.pathname}`).toBe(CODEX.redirect_uris[0]);
    expect(events).toContain('sign-in: alice signed in, returning to 127.0.0.1:53140');
    const code = to.searchParams.get('code') as string;
    expect(() => signIn.challengeFor(CLAUDE_APPS.client_id, code)).toThrow(InvalidGrantError);
  });
});

describe('where the page says the person is sent back to', () => {
  it('names the site for Claude and ChatGPT, and calls a desktop app what it is', () => {
    expect(returnLabel(CLAUDE_RETURN_ADDRESS, 'Claude')).toBe('claude.ai');
    expect(returnLabel('http://127.0.0.1:53140/callback')).toBe('an app on this computer');
    // The name is the app's own claim, and shown as one.
    expect(returnLabel('http://127.0.0.1:53140/callback', 'claude.ai')).toBe(
      'an app on this computer that calls itself “claude.ai”',
    );
  });

  it('knows which addresses are on this computer', () => {
    expect(isLoopbackAddress('http://127.0.0.1:53140/callback')).toBe(true);
    expect(isLoopbackAddress('http://localhost/')).toBe(true);
    expect(isLoopbackAddress('http://[::1]:1/')).toBe(true);
    expect(isLoopbackAddress('https://claude.ai/api/mcp/auth_callback')).toBe(false);
    expect(isLoopbackAddress('http://localhost.attacker.example/')).toBe(false);
    expect(isLoopbackAddress('not a url')).toBe(false);
  });
});

describe('the sign-in page', () => {
  it('sends a person with the right token back to the app, with a code and the app’s state', async () => {
    const { signIn, events } = roster();
    const to = redirectOf(await signIn.submit(await signIn.begin(REQUEST), aliceToken));
    expect(`${to.origin}${to.pathname}`).toBe(CLAUDE_RETURN_ADDRESS);
    expect(to.searchParams.get('code')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(to.searchParams.get('state')).toBe('state-from-the-app');
    expect(events).toContain('sign-in: alice signed in, returning to claude.ai');
  });

  it('names this Roster in the answer, exactly as its metadata does (RFC 9207)', async () => {
    const { signIn } = roster();
    const to = redirectOf(await signIn.submit(await signIn.begin(REQUEST), aliceToken));
    expect(to.searchParams.get('iss')).toBe(new URL(ISSUER).href);
  });

  it('signs ChatGPT in the same way, and its code cannot be traded in as Claude', async () => {
    const { signIn, events } = roster();
    const page = await signIn.begin({
      ...REQUEST,
      clientId: CHATGPT.client_id,
      returnAddress: CHATGPT_RETURN_ADDRESS,
    });
    const to = redirectOf(await signIn.submit(page, aliceToken));
    expect(`${to.origin}${to.pathname}`).toBe(CHATGPT_RETURN_ADDRESS);
    expect(events).toContain('sign-in: alice signed in, returning to chatgpt.com');
    const code = to.searchParams.get('code') as string;
    expect(() => signIn.challengeFor(CLAUDE_APPS.client_id, code)).toThrow(InvalidGrantError);
  });

  it('adds no state when the app sent none', async () => {
    const { signIn } = roster();
    const page = await signIn.begin({ ...REQUEST, state: undefined });
    expect(redirectOf(await signIn.submit(page, aliceToken)).searchParams.has('state')).toBe(false);
  });

  it('accepts a token pasted with a space or a line break around it', async () => {
    const { signIn } = roster();
    const page = await signIn.begin(REQUEST);
    expect((await signIn.submit(page, `  ${aliceToken}\n`)).kind).toBe('signed-in');
  });

  it('refuses a challenge that is not S256-shaped', async () => {
    const { signIn } = roster();
    for (const codeChallenge of ['short', 'x'.repeat(95_000), `${REQUEST.codeChallenge}=`]) {
      await expect(signIn.begin({ ...REQUEST, codeChallenge })).rejects.toThrow(/S256/);
    }
  });

  it('accepts a state of Claude’s length and refuses a very long one', async () => {
    const { signIn } = roster();
    await expect(
      signIn.begin({ ...REQUEST, state: 's'.repeat(MAX_STATE_LENGTH) }),
    ).resolves.toBeTypeOf('string');
    await expect(
      signIn.begin({ ...REQUEST, state: 's'.repeat(MAX_STATE_LENGTH + 1) }),
    ).rejects.toThrow(/state is longer/);
  });

  it('says where an open page returns to, which is what the page shows', async () => {
    const { signIn } = roster();
    expect(await signIn.returnsTo(await signIn.begin(REQUEST))).toBe('claude.ai');
  });

  it('refuses a token that is not configured, and shows the page again', async () => {
    const { signIn } = roster();
    const page = await signIn.begin(REQUEST);
    expect(await signIn.submit(page, generateToken())).toEqual({
      kind: 'wrong-token',
      returnsTo: 'claude.ai',
    });
  });

  it('still works after wrong tokens', async () => {
    const { signIn } = roster();
    const page = await signIn.begin(REQUEST);
    for (let i = 0; i < 10; i += 1) await signIn.submit(page, 'not-a-token');
    expect((await signIn.submit(page, aliceToken)).kind).toBe('signed-in');
  });

  it('still ends at the app when it is submitted twice, as a double click does', async () => {
    const { signIn } = roster();
    const page = await signIn.begin(REQUEST);
    const first = redirectOf(await signIn.submit(page, aliceToken));
    const second = redirectOf(await signIn.submit(page, aliceToken));
    // The browser follows the second answer. Its code must work on its own.
    expect(second.searchParams.get('code')).not.toBe(first.searchParams.get('code'));
    const code = second.searchParams.get('code') as string;
    signIn.challengeFor(CLAUDE_APPS.client_id, code);
    await expect(signIn.redeem(CLAUDE_APPS.client_id, code)).resolves.toHaveProperty(
      'access_token',
    );
  });

  it('is not pushed out by a stranger opening many pages', async () => {
    // The review's scenario: a thousand pages opened before the person pastes.
    const { signIn } = roster();
    const page = await signIn.begin(REQUEST);
    for (let i = 0; i < 1500; i += 1) await signIn.begin(REQUEST);
    expect((await signIn.submit(page, aliceToken)).kind).toBe('signed-in');
  });

  it('expires', async () => {
    const { signIn, clock } = roster();
    const page = await signIn.begin(REQUEST);
    clock.now += PAGE_TTL_MS;
    expect((await signIn.submit(page, aliceToken)).kind).toBe('expired');
  });

  it('refuses a page it never issued', async () => {
    const { signIn } = roster();
    expect((await signIn.submit('made-up', aliceToken)).kind).toBe('expired');
    expect((await signIn.submit('', aliceToken)).kind).toBe('expired');
    expect((await signIn.submit('x'.repeat(100_000), aliceToken)).kind).toBe('expired');
  });

  it('refuses a page issued by another Roster', async () => {
    const page = await roster({ key: randomBytes(32) }).signIn.begin(REQUEST);
    expect((await roster().signIn.submit(page, aliceToken)).kind).toBe('expired');
  });

  it('refuses a page whose request was edited', async () => {
    // The form carries the request. Changing where it returns to, or the
    // challenge, must break the signature, not move the code.
    const { signIn } = roster();
    const [header, body, signature] = (await signIn.begin(REQUEST)).split('.');
    const claims = JSON.parse(Buffer.from(body as string, 'base64url').toString());
    const edited = Buffer.from(
      JSON.stringify({ ...claims, ret: 'https://attacker.example/callback' }),
    ).toString('base64url');
    expect((await signIn.submit(`${header}.${edited}.${signature}`, aliceToken)).kind).toBe(
      'expired',
    );
  });

  it('cannot be used as a token, and a token cannot be used as a page', async () => {
    const { signIn } = roster();
    const page = await signIn.begin(REQUEST);
    await expect(signIn.ownerFor(page)).rejects.toThrow(UnauthenticatedError);
    await expect(signIn.renew(CLAUDE_APPS.client_id, page)).rejects.toThrow(InvalidGrantError);
    const { access, refresh } = await signInAs(signIn, aliceToken);
    expect((await signIn.submit(access, aliceToken)).kind).toBe('expired');
    expect((await signIn.submit(refresh, aliceToken)).kind).toBe('expired');
  });

  it('never logs the token that was entered', async () => {
    const { signIn, events } = roster();
    const wrong = generateToken();
    const page = await signIn.begin(REQUEST);
    await signIn.submit(page, wrong);
    await signIn.submit(page, aliceToken);
    expect(events.join('\n')).not.toContain(wrong);
    expect(events.join('\n')).not.toContain(aliceToken);
  });

  it('refuses a request for tokens meant for a different server', async () => {
    const { signIn } = roster();
    await expect(
      signIn.begin({ ...REQUEST, resource: new URL('https://other.example.com/mcp') }),
    ).rejects.toThrow(InvalidTargetError);
  });

  it('accepts a request that names this server', async () => {
    const { signIn } = roster();
    await expect(signIn.begin({ ...REQUEST, resource: new URL(RESOURCE) })).resolves.toBeTruthy();
    await expect(
      signIn.begin({ ...REQUEST, resource: new URL(`${RESOURCE}/`) }),
    ).resolves.toBeTruthy();
  });
});

describe('the code', () => {
  it('is traded for an access token and a refresh token', async () => {
    const { signIn } = roster();
    const { tokens } = await signInAs(signIn, aliceToken);
    expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: ACCESS_TOKEN_SECONDS });
    expect(tokens.access_token).not.toBe(tokens.refresh_token);
  });

  it('hands the app the challenge it sent when the sign-in started', async () => {
    const { signIn } = roster();
    const code = await codeFor(signIn, aliceToken);
    expect(signIn.challengeFor(CLAUDE_APPS.client_id, code)).toBe(REQUEST.codeChallenge);
  });

  it('can be traded once', async () => {
    const { signIn } = roster();
    const code = await codeFor(signIn, aliceToken);
    signIn.challengeFor(CLAUDE_APPS.client_id, code);
    await signIn.redeem(CLAUDE_APPS.client_id, code);
    expect(() => signIn.challengeFor(CLAUDE_APPS.client_id, code)).toThrow(InvalidGrantError);
    await expect(signIn.redeem(CLAUDE_APPS.client_id, code)).rejects.toThrow(InvalidGrantError);
  });

  it('is spent by the trade itself, not only by the next attempt to start one', async () => {
    const { signIn } = roster();
    const code = await codeFor(signIn, aliceToken);
    signIn.challengeFor(CLAUDE_APPS.client_id, code);
    await signIn.redeem(CLAUDE_APPS.client_id, code);
    await expect(signIn.redeem(CLAUDE_APPS.client_id, code)).rejects.toThrow(InvalidGrantError);
  });

  it('is spent by a second attempt to start the trade', async () => {
    // The caller checks the app's answer to the challenge between the two
    // steps. A wrong answer stops there, and must not leave a second try: so a
    // second start is refused and takes the code with it.
    const { signIn } = roster();
    const code = await codeFor(signIn, aliceToken);
    signIn.challengeFor(CLAUDE_APPS.client_id, code);
    expect(() => signIn.challengeFor(CLAUDE_APPS.client_id, code)).toThrow(InvalidGrantError);
    await expect(signIn.redeem(CLAUDE_APPS.client_id, code)).rejects.toThrow(InvalidGrantError);
  });

  it('cannot be traded without answering the challenge first', async () => {
    const { signIn } = roster();
    const code = await codeFor(signIn, aliceToken);
    await expect(signIn.redeem(CLAUDE_APPS.client_id, code)).rejects.toThrow(InvalidGrantError);
  });

  it('expires', async () => {
    const { signIn, clock } = roster();
    const code = await codeFor(signIn, aliceToken);
    clock.now += CODE_TTL_MS;
    expect(() => signIn.challengeFor(CLAUDE_APPS.client_id, code)).toThrow(InvalidGrantError);
  });

  it('belongs to the app it was issued to', async () => {
    const { signIn } = roster();
    const code = await codeFor(signIn, aliceToken);
    expect(() => signIn.challengeFor('another-app', code)).toThrow(InvalidGrantError);
  });

  it('is refused when the app names a different return address', async () => {
    const { signIn } = roster();
    const code = await codeFor(signIn, aliceToken);
    signIn.challengeFor(CLAUDE_APPS.client_id, code);
    await expect(
      signIn.redeem(CLAUDE_APPS.client_id, code, 'https://attacker.example/callback'),
    ).rejects.toThrow(InvalidGrantError);
  });

  it('is refused when it was never issued', () => {
    const { signIn } = roster();
    expect(() => signIn.challengeFor(CLAUDE_APPS.client_id, 'made-up')).toThrow(InvalidGrantError);
  });
});

describe('the access token', () => {
  it('belongs to the owner of the API token that was entered', async () => {
    const { signIn } = roster();
    const alice = await signInAs(signIn, aliceToken);
    const bob = await signInAs(signIn, bobToken);
    expect(await signIn.ownerFor(alice.access)).toBe(ownerIdForName('alice'));
    expect(await signIn.ownerFor(bob.access)).toBe(ownerIdForName('bob'));
  });

  it('stops working after an hour', async () => {
    const { signIn, clock } = roster();
    const { access } = await signInAs(signIn, aliceToken);
    clock.now += (ACCESS_TOKEN_SECONDS - 1) * 1000;
    await expect(signIn.ownerFor(access)).resolves.toBe(ownerIdForName('alice'));
    clock.now += 2000;
    await expect(signIn.ownerFor(access)).rejects.toThrow(UnauthenticatedError);
  });

  it('is refused with invalid_token, which is what tells the app to renew', async () => {
    const { signIn, clock } = roster();
    const { access } = await signInAs(signIn, aliceToken);
    clock.now += (ACCESS_TOKEN_SECONDS + 1) * 1000;
    const refusal = await signIn.ownerFor(access).catch((err: unknown) => err);
    expect((refusal as UnauthenticatedError).challenge.error).toBe('invalid_token');
  });

  it('cannot be replaced by the refresh token', async () => {
    const { signIn } = roster();
    const { refresh } = await signInAs(signIn, aliceToken);
    await expect(signIn.ownerFor(refresh)).rejects.toThrow(UnauthenticatedError);
  });

  it('is refused when one character of it is changed', async () => {
    const { signIn } = roster();
    const { access } = await signInAs(signIn, aliceToken);
    // A character in the middle of the signature. The last one carries two
    // padding bits that decoders ignore, so changing it can leave the
    // signature as it was, and this test failed about one run in sixteen.
    const at = access.lastIndexOf('.') + 10;
    const changed = access.slice(0, at) + (access[at] === 'A' ? 'B' : 'A') + access.slice(at + 1);
    await expect(signIn.ownerFor(changed)).rejects.toThrow(UnauthenticatedError);
  });

  it('cannot be edited to name somebody else', async () => {
    const { signIn } = roster();
    const { access } = await signInAs(signIn, aliceToken);
    const [header, payload, signature] = access.split('.') as [string, string, string];
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const forged = Buffer.from(JSON.stringify({ ...claims, sub: 'bob' })).toString('base64url');
    await expect(signIn.ownerFor(`${header}.${forged}.${signature}`)).rejects.toThrow(
      UnauthenticatedError,
    );
  });

  it('is refused when it was signed with a different key', async () => {
    const other = roster({ key: randomBytes(32) });
    const { access } = await signInAs(other.signIn, aliceToken);
    await expect(roster().signIn.ownerFor(access)).rejects.toThrow(UnauthenticatedError);
  });

  // One key copied to two installs must not make a sign-in at one of them work
  // at the other. The two checks are tested apart, so that neither hides the
  // absence of the other.
  it('is refused when it was issued for a different server, even with the same key', async () => {
    const elsewhere = roster({ resource: 'https://other.example.com/mcp' });
    const { access } = await signInAs(elsewhere.signIn, aliceToken);
    await expect(roster().signIn.ownerFor(access)).rejects.toThrow(UnauthenticatedError);
  });

  it('is refused when it was issued by a different server, even with the same key', async () => {
    const elsewhere = roster({ issuer: 'https://other.example.com/' });
    const { access } = await signInAs(elsewhere.signIn, aliceToken);
    await expect(roster().signIn.ownerFor(access)).rejects.toThrow(UnauthenticatedError);
  });

  it('says in the log why a token was refused, without the token', async () => {
    const { signIn, clock, events } = roster();
    const { access } = await signInAs(signIn, aliceToken);
    clock.now += (ACCESS_TOKEN_SECONDS + 1) * 1000;
    await signIn.ownerFor(access).catch(() => {});
    expect(events).toContain('sign-in: refused an access token (expired)');
    expect(events.join('\n')).not.toContain(access);
  });
});

describe('renewing', () => {
  it('gives a new access token and keeps the same refresh token', async () => {
    const { signIn, clock } = roster();
    const first = await signInAs(signIn, aliceToken);
    clock.now += 50 * 60 * 1000;
    const renewed = await signIn.renew(CLAUDE_APPS.client_id, first.refresh);
    expect(renewed.access_token).not.toBe(first.access);
    expect(renewed.refresh_token).toBe(first.refresh);
    expect(await signIn.ownerFor(renewed.access_token)).toBe(ownerIdForName('alice'));
  });

  it('does not accept an access token in place of the refresh token', async () => {
    const { signIn } = roster();
    const { access } = await signInAs(signIn, aliceToken);
    await expect(signIn.renew(CLAUDE_APPS.client_id, access)).rejects.toThrow(InvalidGrantError);
  });

  it('is refused for a different app', async () => {
    const { signIn } = roster();
    const { refresh } = await signInAs(signIn, aliceToken);
    await expect(signIn.renew('another-app', refresh)).rejects.toThrow(InvalidGrantError);
  });

  it('works until the sign-in ends, and not after', async () => {
    const { signIn, clock } = roster();
    const { refresh } = await signInAs(signIn, aliceToken);
    clock.now += SIGN_IN_DAYS * DAY_MS - 60_000;
    await expect(signIn.renew(CLAUDE_APPS.client_id, refresh)).resolves.toBeDefined();
    clock.now += 60_000;
    await expect(signIn.renew(CLAUDE_APPS.client_id, refresh)).rejects.toThrow(InvalidGrantError);
  });

  it('does not push the end of the sign-in further away', async () => {
    // Renewing every hour for ninety days must not add up to a ninety-first.
    const { signIn, clock } = roster();
    const { refresh } = await signInAs(signIn, aliceToken);
    clock.now += SIGN_IN_DAYS * DAY_MS - 10 * 60 * 1000;
    const last = await signIn.renew(CLAUDE_APPS.client_id, refresh);
    expect(last.expires_in).toBe(10 * 60);
    clock.now += 10 * 60 * 1000;
    await expect(signIn.ownerFor(last.access_token)).rejects.toThrow(UnauthenticatedError);
  });
});

describe('a sign-in and the API token it was made with', () => {
  /** The same Roster after a restart with a changed ROSTER_TOKENS. */
  const restartedWith = (tokens: Record<string, string>) =>
    roster({ entries: entriesFor(tokens) }).signIn;

  it('survives a restart, because nothing about it is stored', async () => {
    const { access, refresh } = await signInAs(roster().signIn, aliceToken);
    const restarted = roster().signIn;
    expect(await restarted.ownerFor(access)).toBe(ownerIdForName('alice'));
    await expect(restarted.renew(CLAUDE_APPS.client_id, refresh)).resolves.toBeDefined();
  });

  it('ends when the person’s API token is replaced', async () => {
    const { access, refresh } = await signInAs(roster().signIn, aliceToken);
    const restarted = restartedWith({ alice: generateToken(), bob: bobToken });
    await expect(restarted.ownerFor(access)).rejects.toThrow(UnauthenticatedError);
    await expect(restarted.renew(CLAUDE_APPS.client_id, refresh)).rejects.toThrow(
      InvalidGrantError,
    );
  });

  it('ends when the person is removed', async () => {
    const { access, refresh } = await signInAs(roster().signIn, aliceToken);
    const restarted = restartedWith({ bob: bobToken });
    await expect(restarted.ownerFor(access)).rejects.toThrow(UnauthenticatedError);
    await expect(restarted.renew(CLAUDE_APPS.client_id, refresh)).rejects.toThrow(
      InvalidGrantError,
    );
  });

  it('is not passed on to someone who is later given the same name', async () => {
    // Remove alice, then add a different person as "alice". The owner id is
    // derived from the name, so without the fingerprint the old alice's app
    // would be signed in to the new alice's accounts.
    const { access } = await signInAs(roster().signIn, aliceToken);
    const restarted = restartedWith({ alice: generateToken() });
    await expect(restarted.ownerFor(access)).rejects.toThrow(UnauthenticatedError);
  });

  it('is untouched when somebody else’s token changes', async () => {
    const { access } = await signInAs(roster().signIn, aliceToken);
    const restarted = restartedWith({ alice: aliceToken, bob: generateToken() });
    expect(await restarted.ownerFor(access)).toBe(ownerIdForName('alice'));
  });
});

describe('the resolver with sign-in on', () => {
  function resolverFor(signIn: BrowserSignIn) {
    return new SignInOwnerResolver(new TokenOwnerResolver({ entries: ENTRIES }), signIn);
  }
  const bearer = (credential: string) => ({ authorization: `Bearer ${credential}` });

  it('says which kind it is', () => {
    expect(resolverFor(roster().signIn).kind).toBe('sign-in');
  });

  it('names owners the same way the token resolver does', () => {
    expect(resolverFor(roster().signIn).nameFor(ownerIdForName('bob'))).toBe('bob');
  });

  it('still accepts an API token', async () => {
    const resolver = resolverFor(roster().signIn);
    expect(await resolver.resolve(bearer(aliceToken))).toBe(ownerIdForName('alice'));
  });

  it('resolves a signed-in app to the same owner as the API token', async () => {
    const { signIn } = roster();
    const { access } = await signInAs(signIn, aliceToken);
    const resolver = resolverFor(signIn);
    expect(await resolver.resolve(bearer(access))).toBe(await resolver.resolve(bearer(aliceToken)));
  });

  it('refuses a refresh token used as a credential', async () => {
    const { signIn } = roster();
    const { refresh } = await signInAs(signIn, aliceToken);
    await expect(resolverFor(signIn).resolve(bearer(refresh))).rejects.toThrow(
      UnauthenticatedError,
    );
  });

  it('refuses an unsigned token that claims to be alice', async () => {
    const unsigned = (signature: string) =>
      [
        Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url'),
        Buffer.from(
          JSON.stringify({ sub: 'alice', iss: ISSUER, aud: RESOURCE, use: 'access' }),
        ).toString('base64url'),
        signature,
      ].join('.');
    const resolver = resolverFor(roster().signIn);
    for (const forged of [unsigned(''), unsigned('AAAA')]) {
      await expect(resolver.resolve(bearer(forged))).rejects.toThrow(UnauthenticatedError);
    }
  });

  it('asks for credentials when none are sent', async () => {
    const refusal = await resolverFor(roster().signIn)
      .resolve({})
      .catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(UnauthenticatedError);
    // No error code when nothing was presented (RFC 6750 §3.1).
    expect((refusal as UnauthenticatedError).challenge.error).toBeUndefined();
  });
});

describe('what a Roster with sign-in needs', () => {
  it('refuses a key that is not 32 bytes', () => {
    expect(() => roster({ key: randomBytes(16) })).toThrow(/32-byte key/);
  });

  it('refuses to exist with nobody who could sign in', () => {
    expect(() => roster({ entries: [] })).toThrow(/at least one token entry/);
  });

  it('points a 401 at the document that describes this server', () => {
    expect(roster().signIn.resourceMetadataUrl).toBe(
      'https://roster.example.com/.well-known/oauth-protected-resource/mcp',
    );
  });
});

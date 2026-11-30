/**
 * Browser sign-in over real HTTP, the way an app and a browser go through it.
 *
 * sign-in.test.ts proves the decisions. This proves they are WIRED: that the
 * endpoints exist where an app looks for them, that the page is safe to type a
 * token into, and that a token obtained this way opens `/mcp`. It also pins
 * what must stay absent when sign-in is off.
 *
 * The app under test listens on loopback, and its public address is a made-up
 * https one. That is how it runs for real, too: Roster listens on plain http
 * and something in front of it terminates TLS.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/http';
import {
  BrowserSignIn,
  CHATGPT_RETURN_ADDRESS,
  CLAUDE_RETURN_ADDRESS,
  SignInOwnerResolver,
} from '../src/sign-in';
import {
  TokenOwnerResolver,
  formatTokenEntry,
  generateToken,
  parseTokenEntries,
} from '../src/token-auth';

const PUBLIC = 'https://roster.example.com';
const aliceToken = generateToken();
const entries = parseTokenEntries(formatTokenEntry('alice', aliceToken));

let withSignIn: HttpServer;
let withoutSignIn: HttpServer;
let base: string;
let baseWithout: string;

function listen(app: ReturnType<typeof createApp>['app']): Promise<HttpServer> {
  return new Promise((done) => {
    const server = app.listen(0, '127.0.0.1', () => done(server));
  });
}
const addressOf = (server: HttpServer) =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

beforeAll(async () => {
  const tokens = new TokenOwnerResolver({ entries });
  const signIn = new BrowserSignIn({
    issuer: `${PUBLIC}/`,
    resource: `${PUBLIC}/mcp`,
    key: randomBytes(32),
    entries,
  });
  withSignIn = await listen(
    createApp({ resolver: new SignInOwnerResolver(tokens, signIn), deps: {}, signIn }).app,
  );
  withoutSignIn = await listen(createApp({ resolver: tokens, deps: {} }).app);
  base = addressOf(withSignIn);
  baseWithout = addressOf(withoutSignIn);
});

afterAll(async () => {
  for (const server of [withSignIn, withoutSignIn]) {
    await new Promise<void>((done) => server.close(() => done()));
  }
});

const initialize = {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'sign-in-http-test', version: '0.0.0' },
    },
  }),
};

function initializeAs(credential: string): Promise<Response> {
  return fetch(`${base}/mcp`, {
    ...initialize,
    headers: { ...initialize.headers, Authorization: `Bearer ${credential}` },
  });
}

const form = (fields: Record<string, string>): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
  redirect: 'manual',
});

/** What the Codex app sends to /register. */
const CODEX_REGISTRATION = {
  client_name: 'Codex',
  redirect_uris: ['http://127.0.0.1:53140/callback'],
  token_endpoint_auth_method: 'none',
  application_type: 'native',
  scope: 'offline_access',
};

/** What an app holds while a sign-in is under way. */
function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

function authorizeUrl(challenge: string, overrides: Record<string, string> = {}): string {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: 'claude',
    redirect_uri: CLAUDE_RETURN_ADDRESS,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    resource: `${PUBLIC}/mcp`,
    ...overrides,
  });
  return `${base}/authorize?${query.toString()}`;
}

/** Open the sign-in page as a browser would, and return the id its form carries. */
async function openPage(
  challenge: string,
): Promise<{ pageId: string; html: string; res: Response }> {
  const res = await fetch(authorizeUrl(challenge), { redirect: 'manual' });
  const html = await res.text();
  const pageId = /name="page" value="([^"]+)"/.exec(html)?.[1] ?? '';
  return { pageId, html, res };
}

/** Sign in on the page and return the code the app would be handed. */
async function codeFor(challenge: string, token = aliceToken): Promise<string> {
  const { pageId } = await openPage(challenge);
  const res = await fetch(`${base}/sign-in`, form({ page: pageId, token }));
  return new URL(res.headers.get('Location') ?? 'http://none').searchParams.get('code') ?? '';
}

function trade(fields: Record<string, string>): Promise<Response> {
  return fetch(`${base}/token`, form({ client_id: 'claude', ...fields }));
}

async function signedIn(): Promise<{ access_token: string; refresh_token: string }> {
  const { verifier, challenge } = pkce();
  const res = await trade({
    grant_type: 'authorization_code',
    code: await codeFor(challenge),
    code_verifier: verifier,
  });
  return (await res.json()) as { access_token: string; refresh_token: string };
}

describe('a Roster with sign-in off', () => {
  it('has none of the sign-in addresses', async () => {
    const paths = [
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server',
      '/authorize?client_id=claude',
    ];
    for (const path of paths) {
      expect((await fetch(`${baseWithout}${path}`)).status, path).toBe(404);
    }
    for (const path of ['/register', '/token', '/sign-in']) {
      expect((await fetch(`${baseWithout}${path}`, { method: 'POST' })).status, path).toBe(404);
    }
  });

  it('does not point a 401 at a sign-in that is not there', async () => {
    const res = await fetch(`${baseWithout}/mcp`, initialize);
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).not.toContain('resource_metadata');
  });
});

describe('how an app finds the sign-in', () => {
  it('is told where to look by the 401', async () => {
    // Claude starts a sign-in only from a 401 that carries this pointer.
    const res = await fetch(`${base}/mcp`, initialize);
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain(
      `resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it('reads there that this server signs people in itself', async () => {
    const doc = (await (
      await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)
    ).json()) as Record<string, unknown>;
    // `resource` has to equal the address a person types into Claude.
    expect(doc.resource).toBe(`${PUBLIC}/mcp`);
    expect(doc.authorization_servers).toEqual([`${PUBLIC}/`]);
  });

  it('reads where the endpoints are, at the public address', async () => {
    const doc = (await (
      await fetch(`${base}/.well-known/oauth-authorization-server`)
    ).json()) as Record<string, unknown>;
    expect(doc).toMatchObject({
      issuer: `${PUBLIC}/`,
      authorization_endpoint: `${PUBLIC}/authorize`,
      token_endpoint: `${PUBLIC}/token`,
      registration_endpoint: `${PUBLIC}/register`,
      code_challenge_methods_supported: ['S256'],
    });
    expect(doc.token_endpoint_auth_methods_supported).toContain('none');
    // Not offered, so Claude registers itself instead of sending an address
    // that Roster would have to fetch.
    expect(doc.client_id_metadata_document_supported).toBeUndefined();
  });

  it('says that its answers name it (RFC 9207), which ChatGPT needs for its fixed address', async () => {
    const doc = (await (
      await fetch(`${base}/.well-known/oauth-authorization-server`)
    ).json()) as Record<string, unknown>;
    expect(doc.authorization_response_iss_parameter_supported).toBe(true);
  });
});

describe('registering an app', () => {
  const register = (redirectUris: string[]) =>
    fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude',
        redirect_uris: redirectUris,
        token_endpoint_auth_method: 'none',
      }),
    });

  it('gives Claude the fixed client, with no secret', async () => {
    const res = await register([CLAUDE_RETURN_ADDRESS]);
    expect(res.status).toBe(201);
    const client = (await res.json()) as Record<string, unknown>;
    expect(client.client_id).toBe('claude');
    expect(client.redirect_uris).toEqual([CLAUDE_RETURN_ADDRESS]);
    expect(client.client_secret).toBeUndefined();
  });

  it('gives ChatGPT its own fixed client', async () => {
    const res = await register([CHATGPT_RETURN_ADDRESS]);
    expect(res.status).toBe(201);
    const client = (await res.json()) as Record<string, unknown>;
    expect(client.client_id).toBe('chatgpt');
    expect(client.redirect_uris).toEqual([CHATGPT_RETURN_ADDRESS]);
    expect(client.client_secret).toBeUndefined();
  });

  it('refuses an app that returns anywhere else', async () => {
    const res = await register(['https://attacker.example/callback']);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_client_metadata');
  });

  it('gives a desktop app that returns to this computer a client of its own, as Codex asks', async () => {
    const res = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(CODEX_REGISTRATION),
    });
    expect(res.status).toBe(201);
    const client = (await res.json()) as Record<string, unknown>;
    expect(client.client_id).toMatch(/^desktop\./);
    expect(client.client_name).toBe('Codex');
    expect(client.redirect_uris).toEqual(CODEX_REGISTRATION.redirect_uris);
    expect(client.client_secret).toBeUndefined();
  });
});

describe('the sign-in page', () => {
  it('is shown to a person an app sends over', async () => {
    const { res, html, pageId } = await openPage(pkce().challenge);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    expect(html).toContain('Sign in to Roster');
    // The form carries the request, signed: three dot-separated parts.
    expect(pageId).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  });

  it('names the site the person is sent back to', async () => {
    const { html } = await openPage(pkce().challenge);
    expect(html).toContain('<strong>claude.ai</strong>');
  });

  it('cannot be framed, cached, or made to run a script', async () => {
    const { res } = await openPage(pkce().challenge);
    const policy = res.headers.get('Content-Security-Policy') ?? '';
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).not.toContain('unsafe-inline');
    expect(policy).not.toContain('script-src');
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
  });

  it('allows exactly the stylesheet it sends', async () => {
    // The policy names the stylesheet by hash. If the two drift apart the page
    // still works and is merely unstyled, which nobody would report.
    const { res, html } = await openPage(pkce().challenge);
    const style = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
    const hash = createHash('sha256').update(style).digest('base64');
    expect(res.headers.get('Content-Security-Policy')).toContain(`style-src 'sha256-${hash}'`);
  });

  it('lets its form be followed back to the app', async () => {
    // Browsers apply `form-action` to the redirect after the form as well.
    const { res } = await openPage(pkce().challenge);
    expect(res.headers.get('Content-Security-Policy')).toContain(
      "form-action 'self' https://claude.ai https://chatgpt.com " +
        'http://127.0.0.1:* http://localhost:* http://[::1]:*;',
    );
  });

  it('is not shown for an app Roster does not know', async () => {
    const res = await fetch(authorizeUrl(pkce().challenge, { client_id: 'someone-else' }), {
      redirect: 'manual',
    });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain('<form');
  });

  it('is not shown, and nobody is redirected, for a return address that is not Claude’s', async () => {
    // The dangerous request: a real Roster page that would send the code to
    // somebody else. It must end here, not at the other address with an error.
    const res = await fetch(
      authorizeUrl(pkce().challenge, { redirect_uri: 'https://attacker.example/callback' }),
      { redirect: 'manual' },
    );
    expect(res.status).toBe(400);
    expect(res.headers.get('Location')).toBeNull();
    expect(await res.text()).not.toContain('<form');
  });

  it('sends an app that asks without a challenge back with an error, not to the page', async () => {
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: 'claude',
      redirect_uri: CLAUDE_RETURN_ADDRESS,
      state: 'xyz',
    });
    const res = await fetch(`${base}/authorize?${query.toString()}`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get('Location') ?? '');
    expect(to.origin).toBe('https://claude.ai');
    expect(to.searchParams.get('error')).toBe('invalid_request');
    // The SDK writes this refusal; Roster's name is added to it all the same.
    expect(to.searchParams.get('iss')).toBe(`${PUBLIC}/`);
  });

  it('does not send ChatGPT’s sign-in to Claude’s address, or the other way round', async () => {
    for (const [clientId, address] of [
      ['chatgpt', CLAUDE_RETURN_ADDRESS],
      ['claude', CHATGPT_RETURN_ADDRESS],
    ] as const) {
      const res = await fetch(
        authorizeUrl(pkce().challenge, { client_id: clientId, redirect_uri: address }),
        { redirect: 'manual' },
      );
      expect(res.status, clientId).toBe(400);
      expect(res.headers.get('Location'), clientId).toBeNull();
    }
  });

  it('sends an app that wants tokens for another server back with an error', async () => {
    const res = await fetch(
      authorizeUrl(pkce().challenge, { resource: 'https://other.example.com/mcp' }),
      { redirect: 'manual' },
    );
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('Location') ?? '').searchParams.get('error')).toBe(
      'invalid_target',
    );
  });
});

describe('submitting the page', () => {
  it('sends the person back to Claude with a code and the app’s state', async () => {
    const { pageId } = await openPage(pkce().challenge);
    const res = await fetch(`${base}/sign-in`, form({ page: pageId, token: aliceToken }));
    expect(res.status).toBe(303);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const to = new URL(res.headers.get('Location') ?? '');
    expect(`${to.origin}${to.pathname}`).toBe(CLAUDE_RETURN_ADDRESS);
    expect(to.searchParams.get('state')).toBe('xyz');
    expect(to.searchParams.get('code')).toBeTruthy();
  });

  it('shows the page again for a wrong token, without sending anybody anywhere', async () => {
    const { pageId } = await openPage(pkce().challenge);
    const wrong = generateToken();
    const res = await fetch(`${base}/sign-in`, form({ page: pageId, token: wrong }));
    const html = await res.text();
    expect(res.status).toBe(403);
    expect(res.headers.get('Location')).toBeNull();
    expect(html).toContain(
      'That is not a token for this Roster. Check it with the person who runs it.',
    );
    expect(html).toContain(`name="page" value="${pageId}"`);
    // A refused credential is still a credential: one character off a real
    // one, or a real one for a different Roster.
    expect(html).not.toContain(wrong);
  });

  it('refuses a page id it did not issue', async () => {
    const res = await fetch(`${base}/sign-in`, form({ page: 'made-up', token: aliceToken }));
    expect(res.status).toBe(400);
    expect(res.headers.get('Location')).toBeNull();
    expect(await res.text()).toContain('Sign-in page expired');
  });

  it('answers a body it cannot read with a short error, not a stack trace', async () => {
    for (const path of ['/register', '/token', '/sign-in']) {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"not json\n',
      });
      const text = await res.text();
      expect(res.status, path).toBe(400);
      expect(res.headers.get('content-type'), path).toMatch(/application\/json/);
      expect(text, path).not.toMatch(/at |node_modules|\/app\/|SyntaxError/);
    }
  });

  it('does not answer a GET', async () => {
    expect((await fetch(`${base}/sign-in`)).status).toBe(404);
  });
});

describe('signing in ChatGPT', () => {
  it('goes from the page to /mcp, with this Roster named in the answer', async () => {
    const { verifier, challenge } = pkce();
    const opened = await fetch(
      authorizeUrl(challenge, { client_id: 'chatgpt', redirect_uri: CHATGPT_RETURN_ADDRESS }),
      { redirect: 'manual' },
    );
    const html = await opened.text();
    expect(html).toContain('<strong>chatgpt.com</strong>');
    const pageId = /name="page" value="([^"]+)"/.exec(html)?.[1] ?? '';

    const submitted = await fetch(`${base}/sign-in`, form({ page: pageId, token: aliceToken }));
    expect(submitted.status).toBe(303);
    const to = new URL(submitted.headers.get('Location') ?? '');
    expect(`${to.origin}${to.pathname}`).toBe(CHATGPT_RETURN_ADDRESS);
    expect(to.searchParams.get('iss')).toBe(`${PUBLIC}/`);
    expect(to.searchParams.get('state')).toBe('xyz');

    const traded = await fetch(
      `${base}/token`,
      form({
        client_id: 'chatgpt',
        grant_type: 'authorization_code',
        code: to.searchParams.get('code') ?? '',
        code_verifier: verifier,
        redirect_uri: CHATGPT_RETURN_ADDRESS,
        resource: `${PUBLIC}/mcp`,
      }),
    );
    expect(traded.status).toBe(200);
    const { access_token } = (await traded.json()) as { access_token: string };
    expect((await initializeAs(access_token)).status).toBe(200);
  });
});

describe('signing in a desktop app', () => {
  it('goes from registering to /mcp, and the code is sent to this computer', async () => {
    const registered = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(CODEX_REGISTRATION),
    });
    const { client_id } = (await registered.json()) as { client_id: string };
    const returnAddress = CODEX_REGISTRATION.redirect_uris[0] as string;

    const { verifier, challenge } = pkce();
    const opened = await fetch(
      authorizeUrl(challenge, { client_id, redirect_uri: returnAddress }),
      { redirect: 'manual' },
    );
    const html = await opened.text();
    expect(opened.status).toBe(200);
    expect(html).toContain('<strong>an app on this computer that calls itself “Codex”</strong>');
    const pageId = /name="page" value="([^"]+)"/.exec(html)?.[1] ?? '';

    const submitted = await fetch(`${base}/sign-in`, form({ page: pageId, token: aliceToken }));
    expect(submitted.status).toBe(303);
    const to = new URL(submitted.headers.get('Location') ?? '');
    expect(`${to.origin}${to.pathname}`).toBe(returnAddress);

    const traded = await fetch(
      `${base}/token`,
      form({
        client_id,
        grant_type: 'authorization_code',
        code: to.searchParams.get('code') ?? '',
        code_verifier: verifier,
        redirect_uri: returnAddress,
        resource: `${PUBLIC}/mcp`,
      }),
    );
    expect(traded.status).toBe(200);
    const { access_token, refresh_token } = (await traded.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect((await initializeAs(access_token)).status).toBe(200);

    const renewed = await fetch(
      `${base}/token`,
      form({ client_id, grant_type: 'refresh_token', refresh_token }),
    );
    expect(renewed.status).toBe(200);
  });

  it('may come back on another port, as RFC 8252 allows, but not to another path or computer', async () => {
    // A desktop app gets a fresh port from the system each time it listens.
    // The SDK lets only the port vary, and only on this computer.
    const registered = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(CODEX_REGISTRATION),
    });
    const { client_id } = (await registered.json()) as { client_id: string };
    const open = (redirect_uri: string) =>
      fetch(authorizeUrl(pkce().challenge, { client_id, redirect_uri }), { redirect: 'manual' });

    expect((await open('http://127.0.0.1:9999/callback')).status).toBe(200);
    for (const address of [
      'http://127.0.0.1:53140/elsewhere',
      'http://attacker.example:53140/callback',
    ]) {
      const res = await open(address);
      expect(res.status, address).toBe(400);
      expect(res.headers.get('Location'), address).toBeNull();
    }
  });
});

describe('trading the code', () => {
  it('gives tokens to the app that started the sign-in', async () => {
    const { verifier, challenge } = pkce();
    const res = await trade({
      grant_type: 'authorization_code',
      code: await codeFor(challenge),
      code_verifier: verifier,
      redirect_uri: CLAUDE_RETURN_ADDRESS,
      resource: `${PUBLIC}/mcp`,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toMatchObject({
      token_type: 'Bearer',
      expires_in: 3600,
      access_token: expect.any(String),
      refresh_token: expect.any(String),
    });
  });

  it('refuses an app that did not start it, and the code is then spent', async () => {
    // Somebody who intercepts the code does not have the verifier. Their try
    // fails, and it must also cost the code: the real app then fails too and
    // starts again, which is the safe outcome.
    const { verifier, challenge } = pkce();
    const code = await codeFor(challenge);
    const stolen = await trade({
      grant_type: 'authorization_code',
      code,
      code_verifier: pkce().verifier,
    });
    expect(stolen.status).toBe(400);
    expect(((await stolen.json()) as { error: string }).error).toBe('invalid_grant');

    const real = await trade({ grant_type: 'authorization_code', code, code_verifier: verifier });
    expect(real.status).toBe(400);
  });

  it('refuses a code a second time', async () => {
    const { verifier, challenge } = pkce();
    const code = await codeFor(challenge);
    const fields = { grant_type: 'authorization_code', code, code_verifier: verifier };
    expect((await trade(fields)).status).toBe(200);
    expect((await trade(fields)).status).toBe(400);
  });

  it('refuses an app Roster does not know', async () => {
    const { verifier, challenge } = pkce();
    const res = await trade({
      client_id: 'someone-else',
      grant_type: 'authorization_code',
      code: await codeFor(challenge),
      code_verifier: verifier,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_client');
  });

  it('is not rationed', async () => {
    // A limit here would be one allowance shared by everybody behind the same
    // proxy, and spending it would stop every signed-in app from renewing.
    // See the top of sign-in-routes.ts.
    const statuses = new Set<number>();
    for (let i = 0; i < 60; i += 1) {
      const res = await trade({ grant_type: 'refresh_token', refresh_token: 'not-a-token' });
      statuses.add(res.status);
    }
    expect([...statuses]).toEqual([400]);
  });
});

describe('a signed-in app', () => {
  it('is let in at /mcp', async () => {
    const { access_token } = await signedIn();
    const res = await initializeAs(access_token);
    expect(res.status).toBe(200);
    expect(res.headers.get('Mcp-Session-Id')).toBeTruthy();
  });

  it('is refused with its refresh token', async () => {
    const { refresh_token } = await signedIn();
    const res = await initializeAs(refresh_token);
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
  });

  it('renews its access token', async () => {
    const { refresh_token } = await signedIn();
    const res = await trade({ grant_type: 'refresh_token', refresh_token });
    expect(res.status).toBe(200);
    const renewed = (await res.json()) as { access_token: string; refresh_token: string };
    expect(renewed.refresh_token).toBe(refresh_token);
    expect((await initializeAs(renewed.access_token)).status).toBe(200);
  });

  it('is told invalid_grant when its sign-in is no good, which makes it ask the person again', async () => {
    const res = await trade({ grant_type: 'refresh_token', refresh_token: 'a.b.c' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
  });

  it('leaves the API token working as before', async () => {
    expect((await initializeAs(aliceToken)).status).toBe(200);
  });
});

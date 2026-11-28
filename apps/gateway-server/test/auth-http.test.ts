/**
 * Auth over real HTTP.
 *
 * The unit tests prove the resolver decides correctly. This proves the decision
 * is actually WIRED to the endpoint, and that a 401 says what a client needs to
 * know. That distinction has bitten this codebase before: the write gate passed
 * 173 unit tests and still failed in real use, because the defect was in the
 * transport layer and nothing tested reached it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server as HttpServer } from 'node:http';
import { createApp } from '../src/http';
import { wwwAuthenticate } from '../src/auth';
import {
  TokenOwnerResolver,
  formatTokenEntry,
  generateToken,
  ownerIdForName,
  parseTokenEntries,
} from '../src/token-auth';

const aliceToken = generateToken();
const bobToken = generateToken();
/** Well-formed, and never configured: what a revoked or mistyped token looks like. */
const strangerToken = generateToken();

let http: HttpServer;
let base: string;

beforeAll(async () => {
  const entries = parseTokenEntries(
    [formatTokenEntry('alice', aliceToken), formatTokenEntry('bob', bobToken)].join(','),
  );
  const { app } = createApp({ resolver: new TokenOwnerResolver({ entries }), deps: {} });
  http = await new Promise((done) => {
    const s = app.listen(0, '127.0.0.1', () => done(s));
  });
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((done) => http.close(() => done()));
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
      clientInfo: { name: 'auth-http-test', version: '0.0.0' },
    },
  }),
};

function withAuth(token: string): RequestInit {
  return { ...initialize, headers: { ...initialize.headers, Authorization: `Bearer ${token}` } };
}

describe('an unauthenticated request', () => {
  it('is refused at /mcp', async () => {
    expect((await fetch(`${base}/mcp`, initialize)).status).toBe(401);
  });

  it('is refused even when x-roster-owner is supplied', async () => {
    // In dev mode this header IS the identity. Outside it, honouring the header
    // would make the endpoint an unauthenticated credential vault — so the
    // owner id a real token would resolve to is supplied here, and must buy
    // nothing.
    const res = await fetch(`${base}/mcp`, {
      ...initialize,
      headers: { ...initialize.headers, 'x-roster-owner': ownerIdForName('alice') },
    });
    expect(res.status).toBe(401);
  });

  it('answers with a Bearer challenge', async () => {
    const challenge =
      (await fetch(`${base}/mcp`, initialize)).headers.get('WWW-Authenticate') ?? '';
    expect(challenge).toMatch(/^Bearer realm="roster"/);
  });

  it('omits an error code when no credentials were presented (RFC 6750 §3.1)', async () => {
    const challenge =
      (await fetch(`${base}/mcp`, initialize)).headers.get('WWW-Authenticate') ?? '';
    expect(challenge).not.toContain('error=');
  });

  it('reports invalid_token when a credential WAS presented and is not a token', async () => {
    // The difference tells a client whether to authenticate or to stop
    // retrying a credential that will never work.
    const res = await fetch(`${base}/mcp`, withAuth('not-a-roster-token'));
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
  });

  it('refuses a well-formed token that is not configured', async () => {
    const res = await fetch(`${base}/mcp`, withAuth(strangerToken));
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
  });

  it('never echoes the presented credential back', async () => {
    // A refused credential is still a credential — it may be a real token sent
    // to the wrong server, or one character off a valid one.
    const res = await fetch(`${base}/mcp`, withAuth(strangerToken));
    const everything = `${await res.text()} ${res.headers.get('WWW-Authenticate') ?? ''}`;
    expect(everything).not.toContain(strangerToken);
    expect(everything).not.toContain(strangerToken.slice(4, 20));
  });
});

describe('a configured token', () => {
  it('reaches the MCP endpoint', async () => {
    const res = await fetch(`${base}/mcp`, withAuth(aliceToken));
    expect(res.status).toBe(200);
    expect(res.headers.get('Mcp-Session-Id')).toBeTruthy();
  });

  it('cannot be used to enter another person`s session', async () => {
    // The session id says which conversation this is, never who is calling:
    // every request authenticates on its own, and bob presenting alice's
    // session id must not become alice.
    const opened = await fetch(`${base}/mcp`, withAuth(aliceToken));
    const sessionId = opened.headers.get('Mcp-Session-Id') as string;
    expect(sessionId).toBeTruthy();

    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        ...initialize.headers,
        Authorization: `Bearer ${bobToken}`,
        'Mcp-Session-Id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});

describe('the challenge header cannot be split', () => {
  it('strips CR/LF from a description before it reaches the header', () => {
    // Nothing caller-controlled is supposed to reach here — but header
    // construction is exactly where "supposed to" stops being a guarantee.
    const header = wwwAuthenticate({
      error: 'invalid_token',
      description: 'bad\r\nX-Injected: yes',
    });
    expect(header).not.toMatch(/[\r\n]/);
    expect(header).not.toContain('X-Injected: yes\r');
  });

  it('escapes a quote rather than ending the quoted string early', () => {
    const header = wwwAuthenticate({ error: 'invalid_token', description: 'say "hi"' });
    expect(header).toContain('error_description="say \\"hi\\""');
  });
});

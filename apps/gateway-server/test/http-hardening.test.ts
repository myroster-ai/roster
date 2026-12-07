/**
 * The small protections in http.ts from the security review (ROSTER-12): what
 * every response carries, what a server error shows its caller, how often a
 * stranger can make the log speak, and what a stray rejection does.
 */

import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OwnerResolver } from '../src/auth';
import { createApp, logUnhandledRejection, throttleLines } from '../src/http';

const SECRET = 'ghp_abcdefghijklmnopqrstuvwx0123456789';

let http: HttpServer | undefined;
afterEach(async () => {
  await new Promise<void>((done) => (http ? http.close(() => done()) : done()));
  http = undefined;
});

async function start(resolver: OwnerResolver, localOnly = false): Promise<string> {
  const { app } = createApp({ resolver, deps: {}, localOnly });
  await new Promise<void>((done) => {
    http = app.listen(0, '127.0.0.1', done);
  });
  return `http://127.0.0.1:${(http!.address() as AddressInfo).port}`;
}

const anyone: OwnerResolver = { kind: 'token', resolve: async () => 'owner-1' };

describe('every response', () => {
  it('carries nosniff and HSTS', async () => {
    const res = await fetch(`${await start(anyone)}/healthz`);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000');
  });

  it('leaves HSTS out in dev mode, so localhost is not pinned to https', async () => {
    const origin = await start(anyone, true);
    const res = await fetch(`${origin}/healthz`, { headers: { host: 'localhost' } });
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.has('strict-transport-security')).toBe(false);
  });
});

describe('a server error on /mcp', () => {
  it('tells the caller nothing about Roster’s insides', async () => {
    const broken: OwnerResolver = {
      kind: 'token',
      resolve: async () => {
        throw new Error(`connection to db-internal.example:5432 failed with ${SECRET}`);
      },
    };
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const res = await fetch(`${await start(broken)}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'server_error' });
    // The operator still learns why, redacted.
    const logged = spy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toMatch(/mcp: a request failed \(Error: connection to db-internal/);
    expect(logged).not.toContain(SECRET);
    spy.mockRestore();
  });
});

describe('throttleLines', () => {
  it('prints a line at once, then holds back repeats for the window, and counts them', () => {
    let t = 0;
    const out: string[] = [];
    const write = throttleLines(
      (l) => out.push(l),
      60_000,
      () => t,
    );
    write('auth: rejected token (unknown)');
    for (let i = 0; i < 500; i++) write('auth: rejected token (unknown)');
    write('auth: rejected token (malformed)');
    expect(out).toEqual(['auth: rejected token (unknown)', 'auth: rejected token (malformed)']);
    t = 60_000;
    write('auth: rejected token (unknown)');
    expect(out[2]).toBe('auth: rejected token (unknown) (and 500 more since it was last logged)');
    t = 120_001;
    write('auth: rejected token (unknown)');
    expect(out[3]).toBe('auth: rejected token (unknown)');
  });
});

describe('logUnhandledRejection', () => {
  it('logs the reason redacted, and does not throw', () => {
    const out: string[] = [];
    const listener = logUnhandledRejection((l) => out.push(l));
    expect(() => listener(new Error(`upstream said ${SECRET}`))).not.toThrow();
    expect(() => listener('a string')).not.toThrow();
    expect(out[0]).toMatch(/^unhandled rejection \(Error: upstream said /);
    expect(out.join('\n')).not.toContain(SECRET);
    expect(out[1]).toBe('unhandled rejection (a string)');
  });
});

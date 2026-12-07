/**
 * The pages that register and remove passkeys, over real HTTP. Only an
 * operator's link opens them; the API token opens nothing here.
 */

import { randomBytes } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryPasskeyStore, type PasskeyStore } from '@roster/db';
import { createPasskeyRouter } from '../src/passkey-routes';
import { ApproverPasskeys, makeOperatorLink, type LinkKind } from '../src/passkeys';
import { formatTokenEntry, generateToken, parseTokenEntries } from '../src/token-auth';
import { SoftPasskey, type CreationOptions } from './soft-authenticator';

const ORIGIN = 'https://roster.example.com';
const KEY = randomBytes(32);
const ENTRIES = parseTokenEntries(formatTokenEntry('alice', generateToken()));
const ALICE = ENTRIES[0]!;

let server: HttpServer;
let base: string;
let store: PasskeyStore;
let failing = false;
const reports: string[] = [];

beforeAll(async () => {
  const memory = new InMemoryPasskeyStore();
  // A store that can be made to fail, as an unreachable database does.
  store = new Proxy(memory, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (failing) return Promise.reject(new Error('connection refused'));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  const passkeys = new ApproverPasskeys({
    store,
    publicOrigin: ORIGIN,
    signInKey: KEY,
    entries: ENTRIES,
  });
  const app = express();
  app.use(express.json());
  app.use(
    createPasskeyRouter(
      passkeys,
      (line) => reports.push(line),
      async () => ['linear work'],
    ),
  );
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  failing = false;
});

async function link(kind: LinkKind): Promise<string> {
  const { url } = await makeOperatorLink(kind, {
    signInKey: KEY,
    publicOrigin: ORIGIN,
    entry: ALICE,
  });
  return new URL(url).searchParams.get(kind === 'off' ? 'r' : 'e') as string;
}

const form = (path: string, fields: Record<string, string>, origin = ORIGIN) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: origin },
    body: new URLSearchParams(fields).toString(),
  });

const options = (ref: string, origin = ORIGIN) =>
  fetch(`${base}/passkeys/add/options`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ ref }),
  });

/** What the add page's script does, then the form post. */
async function addPasskey(e: string, device = new SoftPasskey(), label = 'MacBook') {
  const res = await options(e);
  expect(res.status).toBe(200);
  const credential = JSON.stringify(
    device.create((await res.json()) as CreationOptions, { origin: ORIGIN }),
  );
  return form('/passkeys/add', { e, credential, label });
}

describe('the add page', () => {
  it('opens only with an operator link, and may run only its own script', async () => {
    const res = await fetch(`${base}/passkeys/add?e=${await link('add')}`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('the Roster of <strong>alice</strong>');
    expect(html).toContain('data-passkey="register"');
    const policy = res.headers.get('Content-Security-Policy') ?? '';
    expect(policy).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'/);
    expect(policy).toContain("connect-src 'self'");
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
  });

  it('does not open with anything else: a reset link, an edited link, or none', async () => {
    for (const e of [await link('off'), `${await link('add')}x`, '']) {
      expect((await fetch(`${base}/passkeys/add?e=${e}`)).status).toBe(400);
      expect((await options(e)).status).toBe(400);
    }
  });

  it('lists the passkeys already registered, and the trusted accounts', async () => {
    await store.removeAll(ALICE.ownerId, new Date());
    await addPasskey(await link('add'), new SoftPasskey(), 'Desk key');
    const html = await (await fetch(`${base}/passkeys/add?e=${await link('add')}`)).text();
    expect(html).toContain('Already registered: <strong>Desk key</strong>');
    expect(html).toContain('<code>linear work</code>');
    expect(html).toContain('still make their own changes without asking');
  });

  it('registers a passkey, once per link', async () => {
    await store.removeAll(ALICE.ownerId, new Date());
    const e = await link('add');
    const res = await addPasskey(e, new SoftPasskey(), 'Work laptop');
    expect(res.status).toBe(200);
    const added = await res.text();
    expect(added).toContain('The passkey <strong>Work laptop</strong> now approves changes');
    // Said straight away: trusting an account is how to avoid approving each change.
    expect(added).toContain('Tell your assistant to trust it');
    expect(await store.hasAny(ALICE.ownerId)).toBe(true);
    const again = await addPasskey(e);
    expect(again.status).toBe(400);
    expect(await again.text()).toContain('This link has been used');
    expect(await store.list(ALICE.ownerId)).toHaveLength(1);
  });

  it('refuses a post or a challenge request from another site', async () => {
    const e = await link('add');
    expect((await options(e, 'https://evil.example')).status).toBe(403);
    const res = await form('/passkeys/add', { e, credential: '{}' }, 'https://evil.example');
    expect(res.status).toBe(403);
  });

  it('answers a failing database with a page, not a crash', async () => {
    const e = await link('add');
    failing = true;
    const res = await options(e);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'Roster could not finish this. Try again in a moment.',
    });
    expect(reports.at(-1)).toContain(
      'POST /passkeys/add/options failed (Error: connection refused)',
    );
    failing = false;
    expect((await fetch(`${base}/passkeys/add?e=${e}`)).status).toBe(200);
  });
});

describe('the reset page', () => {
  it('lists what it would remove, removes it when the button is pressed, and works once', async () => {
    await store.removeAll(ALICE.ownerId, new Date());
    await addPasskey(await link('add'), new SoftPasskey(), 'Old phone');
    const r = await link('off');

    const page = await fetch(`${base}/passkeys/off?r=${r}`);
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain('Old phone');
    expect(html).not.toContain('<script>');
    expect(await store.hasAny(ALICE.ownerId)).toBe(true);

    const res = await form('/passkeys/off', { r });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Removed one passkey');
    expect(await store.hasAny(ALICE.ownerId)).toBe(false);

    await addPasskey(await link('add'), new SoftPasskey(), 'New phone');
    const again = await form('/passkeys/off', { r });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain('This link has been used');
    expect(await store.hasAny(ALICE.ownerId)).toBe(true);
  });

  it('does not open with an add link, and refuses a post from another site', async () => {
    const r = await link('off');
    expect((await fetch(`${base}/passkeys/off?r=${await link('add')}`)).status).toBe(400);
    expect((await form('/passkeys/off', { r }, 'https://evil.example')).status).toBe(403);
  });
});

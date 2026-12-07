/**
 * The browser script itself, as shipped (PASSKEY_SCRIPT), run against a page
 * with just the parts it touches. The passkey behind `navigator.credentials`
 * is the software one, and the options come from the real service, so what
 * the script posts is checked by the real verification: its base64url code,
 * the shape of its JSON, and which button it says was pressed.
 *
 * The submit event carries no `submitter`, as in Safari before 15.4: the
 * script must still tell Approve from Decline.
 */

import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemoryPasskeyStore } from '@roster/db';
import { PASSKEY_SCRIPT } from '../src/passkey-script';
import { ApproverPasskeys, makeOperatorLink } from '../src/passkeys';
import { formatTokenEntry, generateToken, parseTokenEntries } from '../src/token-auth';
import { SoftPasskey } from './soft-authenticator';

const ORIGIN = 'https://roster.example.com';
const KEY = randomBytes(32);
const ENTRIES = parseTokenEntries(formatTokenEntry('alice', generateToken()));
const ALICE = ENTRIES[0]!;

const toBase64url = (buf: ArrayBuffer): string => Buffer.from(buf).toString('base64url');
const toBuffer = (text: string): ArrayBuffer => {
  const bytes = Buffer.from(text, 'base64url');
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
};

/** A browser credential, as navigator.credentials returns it, from the soft passkey's JSON. */
function asBrowserCredential(
  json: ReturnType<SoftPasskey['create']> | ReturnType<SoftPasskey['get']>,
) {
  const response = Object.fromEntries(
    Object.entries(json.response).map(([k, v]) =>
      typeof v === 'string' ? [k, toBuffer(v)] : [k, v],
    ),
  ) as Record<string, unknown>;
  const { transports } = json.response as { transports?: string[] };
  if (transports) response.getTransports = () => transports;
  return {
    id: json.id,
    rawId: toBuffer(json.rawId),
    type: json.type,
    authenticatorAttachment: 'platform',
    getClientExtensionResults: () => ({}),
    response,
  };
}

interface Page {
  submitted: Promise<Record<string, string>>;
  press: (value: string) => void;
  status: { textContent: string };
}

/** A page with one passkey form, running the script. */
function page(
  kind: 'register' | 'approve',
  ref: string,
  buttons: string[],
  options: () => Promise<unknown>,
  device: SoftPasskey,
): Page {
  const inputs: Record<string, { value: string }> = { credential: { value: '' } };
  if (kind === 'approve') inputs.decision = { value: '' };
  const clicks = new Map<string, Array<() => void>>();
  let onSubmit: ((event: { preventDefault: () => void }) => void) | undefined;
  let resolveSubmitted: (fields: Record<string, string>) => void = () => {};
  const submitted = new Promise<Record<string, string>>((resolve) => (resolveSubmitted = resolve));
  const buttonElements = buttons.map((value) => ({
    value,
    addEventListener: (type: string, fn: () => void) => {
      if (type === 'click') clicks.set(value, [...(clicks.get(value) ?? []), fn]);
    },
  }));
  const form = {
    dataset: { passkey: kind, options: '/options', ref },
    addEventListener: (type: string, fn: typeof onSubmit) => {
      if (type === 'submit') onSubmit = fn;
    },
    querySelector: (selector: string) => {
      const name = /input\[name=(\w+)\]/.exec(selector)?.[1];
      return name ? (inputs[name] ?? null) : null;
    },
    querySelectorAll: (selector: string) =>
      selector === 'button[type=submit]' ? buttonElements : [],
    submit: () =>
      resolveSubmitted(Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value]))),
  };
  const status = { textContent: '' };
  const document = {
    querySelector: (selector: string) => (selector === 'form[data-passkey]' ? form : null),
    getElementById: (id: string) => (id === 'passkey-status' ? status : null),
  };
  const toOptions = (o: Record<string, unknown>) =>
    JSON.parse(JSON.stringify(o, (_k, v) => (v instanceof ArrayBuffer ? toBase64url(v) : v)));
  const navigator = {
    credentials: {
      create: async ({ publicKey }: { publicKey: Record<string, unknown> }) =>
        asBrowserCredential(device.create(toOptions(publicKey), { origin: ORIGIN })),
      get: async ({ publicKey }: { publicKey: Record<string, unknown> }) =>
        asBrowserCredential(device.get(toOptions(publicKey), { origin: ORIGIN })),
    },
  };
  const fetch = async (url: string, init: { body: string }) => {
    expect(url).toBe('/options');
    expect(JSON.parse(init.body)).toEqual({ ref });
    return { ok: true, json: options };
  };
  new Function('document', 'navigator', 'fetch', 'atob', 'btoa', PASSKEY_SCRIPT)(
    document,
    navigator,
    fetch,
    atob,
    btoa,
  );
  return {
    submitted,
    status,
    press: (value) => {
      for (const fn of clicks.get(value) ?? []) fn();
      // No submitter, as in older Safari.
      onSubmit?.({ preventDefault: () => {} });
    },
  };
}

async function setup() {
  const passkeys = new ApproverPasskeys({
    store: new InMemoryPasskeyStore(),
    publicOrigin: ORIGIN,
    signInKey: KEY,
    entries: ENTRIES,
  });
  const { url } = await makeOperatorLink('add', {
    signInKey: KEY,
    publicOrigin: ORIGIN,
    entry: ALICE,
  });
  const ref = new URL(url).searchParams.get('e')!;
  const link = (await passkeys.readLink(['add'], ref))!;
  return { passkeys, ref, link };
}

describe('the passkey script, as shipped', () => {
  it('registers a passkey the server accepts', async () => {
    const { passkeys, ref, link } = await setup();
    const device = new SoftPasskey();
    const p = page('register', ref, [''], () => passkeys.registrationOptions(link), device);
    p.press('');
    const fields = await p.submitted;
    expect(p.status.textContent).toBe('Checking…');
    expect(await passkeys.register(link, fields.credential!, 'MacBook')).toEqual({
      ok: true,
      label: 'MacBook',
    });
  });

  it('approves with an answer the server verifies, and says which button was pressed', async () => {
    const { passkeys, link } = await setup();
    const device = new SoftPasskey();
    const reg = page('register', 'x', [''], () => passkeys.registrationOptions(link), device);
    reg.press('');
    await passkeys.register(link, (await reg.submitted).credential!, 'MacBook');

    for (const [ticket, button] of [
      ['ticket-approve', 'approve'],
      ['ticket-decline', 'decline'],
    ] as const) {
      device.counter += 1;
      const p = page(
        'approve',
        ticket,
        ['approve', 'decline'],
        () => passkeys.approvalOptions(ALICE.ownerId, ticket),
        device,
      );
      p.press(button);
      const fields = await p.submitted;
      expect(fields.decision).toBe(button);
      expect(await passkeys.verifyApproval(ALICE.ownerId, ticket, fields.credential!)).toBe(true);
    }
  });

  it('says so, and posts nothing, when the passkey is cancelled', async () => {
    const { passkeys, ref, link } = await setup();
    const device = new SoftPasskey();
    device.create = () => {
      throw Object.assign(new Error('cancelled'), { name: 'NotAllowedError' });
    };
    const p = page('register', ref, [''], () => passkeys.registrationOptions(link), device);
    p.press('');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(p.status.textContent).toBe(
      'The passkey was cancelled or timed out. Nothing was changed.',
    );
    const posted = await Promise.race([p.submitted, Promise.resolve('nothing')]);
    expect(posted).toBe('nothing');
  });
});

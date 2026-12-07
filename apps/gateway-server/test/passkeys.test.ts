/**
 * Passkeys that approve changes: the links only the operator can make, and
 * the checks a passkey's answer has to pass. Real signatures throughout (see
 * soft-authenticator.ts); what is varied is everything an attacker could vary.
 */

import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemoryPasskeyStore } from '@roster/db';
import {
  ApproverPasskeys,
  cleanLabel,
  LINK_TTL_MS,
  makeOperatorLink,
  type LinkKind,
} from '../src/passkeys';
import { formatTokenEntry, generateToken, parseTokenEntries } from '../src/token-auth';
import { SoftPasskey } from './soft-authenticator';

const ORIGIN = 'https://roster.example.com';
const KEY = randomBytes(32);
const ENTRIES = parseTokenEntries(
  ['alice', 'bob'].map((name) => formatTokenEntry(name, generateToken())).join(','),
);
const ALICE = ENTRIES.find((e) => e.name === 'alice')!;
const BOB = ENTRIES.find((e) => e.name === 'bob')!;

function setup(over: { entries?: typeof ENTRIES } = {}) {
  const clock = { now: Date.UTC(2026, 11, 7, 12, 0, 0) };
  const store = new InMemoryPasskeyStore();
  const events: string[] = [];
  const passkeys = new ApproverPasskeys({
    store,
    publicOrigin: ORIGIN,
    signInKey: KEY,
    entries: over.entries ?? ENTRIES,
    now: () => clock.now,
    onEvent: (line) => events.push(line),
  });
  /** The token in a link the operator made for `entry`. */
  const link = async (kind: LinkKind, entry = ALICE, key = KEY) => {
    const { url } = await makeOperatorLink(kind, {
      signInKey: key,
      publicOrigin: ORIGIN,
      entry,
      now: () => clock.now,
    });
    return new URL(url).searchParams.get(kind === 'off' ? 'r' : 'e') as string;
  };
  /** Register a passkey for `entry` the whole way, as the add page does. */
  const register = async (entry = ALICE, device = new SoftPasskey(), label = 'MacBook') => {
    const read = (await passkeys.readLink(['add'], await link('add', entry)))!;
    const options = await passkeys.registrationOptions(read);
    const answer = device.create(options, { origin: ORIGIN });
    const result = await passkeys.register(read, JSON.stringify(answer), label);
    return { result, device };
  };
  /** Answer the approval challenge for `ticket` with `device`. */
  const approve = async (
    ticket: string,
    device: SoftPasskey,
    opts: { owner?: string; origin?: string; userVerified?: boolean } = {},
  ) => {
    const owner = opts.owner ?? ALICE.ownerId;
    const options = await passkeys.approvalOptions(owner, ticket);
    if (!options) return false;
    const answer = device.get(options, {
      origin: opts.origin ?? ORIGIN,
      userVerified: opts.userVerified,
    });
    return passkeys.verifyApproval(owner, ticket, JSON.stringify(answer));
  };
  return { passkeys, store, clock, events, link, register, approve };
}

describe("the operator's links", () => {
  it('names the person, and is read only as the kind it was made as', async () => {
    const { passkeys, link } = setup();
    const add = await link('add');
    expect((await passkeys.readLink(['add'], add))?.entry.name).toBe('alice');
    expect(await passkeys.readLink(['off'], add)).toBeUndefined();
    const reset = await link('off');
    expect((await passkeys.readLink(['off'], reset))?.entry.name).toBe('alice');
    expect(await passkeys.readLink(['add'], reset)).toBeUndefined();
  });

  it('works for fifteen minutes', async () => {
    const { passkeys, link, clock } = setup();
    const add = await link('add');
    clock.now += LINK_TTL_MS - 1000;
    expect(await passkeys.readLink(['add'], add)).toBeDefined();
    clock.now += 2000;
    expect(await passkeys.readLink(['add'], add)).toBeUndefined();
  });

  it('is refused when made with another key, edited, or for someone no longer listed', async () => {
    const { passkeys, link } = setup({ entries: [BOB] });
    expect(
      await passkeys.readLink(['add'], await link('add', BOB, randomBytes(32))),
    ).toBeUndefined();
    const genuine = await link('add', BOB);
    const [h, p, sig] = genuine.split('.');
    const edited = Buffer.from(p as string, 'base64url')
      .toString()
      .replace('"bob"', '"eve"');
    expect(
      await passkeys.readLink(['add'], `${h}.${Buffer.from(edited).toString('base64url')}.${sig}`),
    ).toBeUndefined();
    // Alice is not in this Roster's ROSTER_TOKENS any more.
    expect(await passkeys.readLink(['add'], await link('add', ALICE))).toBeUndefined();
    expect(await passkeys.readLink(['add'], '')).toBeUndefined();
    expect(await passkeys.readLink(['add'], 'x'.repeat(5000))).toBeUndefined();
  });

  it('is refused when made for another Roster', async () => {
    const { passkeys } = setup();
    const { url } = await makeOperatorLink('add', {
      signInKey: KEY,
      publicOrigin: 'https://other-roster.example.com',
      entry: ALICE,
    });
    expect(
      await passkeys.readLink(['add'], new URL(url).searchParams.get('e') as string),
    ).toBeUndefined();
  });
});

describe('registering a passkey', () => {
  it('keeps it, under its name, for the person the link was made for', async () => {
    const { register, passkeys, store } = setup();
    expect(await passkeys.required(ALICE.ownerId)).toBe(false);
    const { result } = await register();
    expect(result).toEqual({ ok: true, label: 'MacBook' });
    expect(await passkeys.required(ALICE.ownerId)).toBe(true);
    expect(await passkeys.required(BOB.ownerId)).toBe(false);
    expect((await store.list(ALICE.ownerId))[0]?.label).toBe('MacBook');
  });

  it('asks for a passkey bound to this Roster that checks the person', async () => {
    const { passkeys, link } = setup();
    const read = (await passkeys.readLink(['add'], await link('add')))!;
    const options = await passkeys.registrationOptions(read);
    expect(options.rp).toEqual({ name: 'Roster', id: 'roster.example.com' });
    expect(options.authenticatorSelection?.userVerification).toBe('required');
    expect(options.attestation).toBe('none');
  });

  it('registers one passkey per link', async () => {
    const { passkeys, link } = setup();
    const read = (await passkeys.readLink(['add'], await link('add')))!;
    const first = new SoftPasskey();
    await passkeys.register(
      read,
      JSON.stringify(first.create(await passkeys.registrationOptions(read), { origin: ORIGIN })),
      'one',
    );
    const second = new SoftPasskey();
    const again = await passkeys.register(
      read,
      JSON.stringify(second.create(await passkeys.registrationOptions(read), { origin: ORIGIN })),
      'two',
    );
    expect(again).toMatchObject({ ok: false });
    expect(again.ok === false && again.reason).toContain('ask whoever runs Roster to replace');
  });

  it('refuses an answer from another site, without a face or PIN check, or given twice', async () => {
    const { passkeys, link, store } = setup();
    const read = (await passkeys.readLink(['add'], await link('add')))!;
    const device = new SoftPasskey();

    const elsewhere = device.create(await passkeys.registrationOptions(read), {
      origin: 'https://evil.example',
    });
    expect((await passkeys.register(read, JSON.stringify(elsewhere), 'x')).ok).toBe(false);

    const unverified = device.create(await passkeys.registrationOptions(read), {
      origin: ORIGIN,
      userVerified: false,
    });
    expect((await passkeys.register(read, JSON.stringify(unverified), 'x')).ok).toBe(false);

    // Spent: each refusal above used up its challenge, and so does this one.
    const good = device.create(await passkeys.registrationOptions(read), { origin: ORIGIN });
    expect((await passkeys.register(read, JSON.stringify(good), 'x')).ok).toBe(true);
    expect((await passkeys.register(read, JSON.stringify(good), 'x')).ok).toBe(false);
    expect(await store.list(ALICE.ownerId)).toHaveLength(1);
  });

  it('refuses something that is not a passkey answer at all', async () => {
    const { passkeys, link } = setup();
    const read = (await passkeys.readLink(['add'], await link('add')))!;
    for (const junk of ['', 'not json', '[]', '{"no":"id"}', 'x'.repeat(20_000)]) {
      await passkeys.registrationOptions(read);
      expect((await passkeys.register(read, junk, 'x')).ok).toBe(false);
    }
  });

  it('names it in one visible line, sixty characters at most', () => {
    expect(cleanLabel('  Mac‮Book\n\tPro  ')).toBe('MacBook Pro');
    expect(cleanLabel('​ ㅤ')).toBe('Passkey');
    expect(Array.from(cleanLabel('😀'.repeat(100)))).toHaveLength(60);
  });
});

describe('approving with a passkey', () => {
  it('confirms the change it was asked for, with the person checked', async () => {
    const { register, approve, store } = setup();
    const { device } = await register();
    device.counter = 1;
    expect(await approve('ticket-1', device)).toBe(true);
    expect((await store.list(ALICE.ownerId))[0]?.lastUsedAt).toBeInstanceOf(Date);
  });

  it('offers nothing to someone with no passkey', async () => {
    const { passkeys } = setup();
    expect(await passkeys.approvalOptions(ALICE.ownerId, 'ticket-1')).toBeUndefined();
  });

  it('gives out the same challenge while it is live, so nobody can replace the one being answered', async () => {
    const { register, passkeys } = setup();
    const { device } = await register();
    const first = (await passkeys.approvalOptions(ALICE.ownerId, 'ticket-1'))!;
    const again = (await passkeys.approvalOptions(ALICE.ownerId, 'ticket-1'))!;
    expect(again.challenge).toBe(first.challenge);
    device.counter = 1;
    const answer = JSON.stringify(device.get(first, { origin: ORIGIN }));
    expect(await passkeys.verifyApproval(ALICE.ownerId, 'ticket-1', answer)).toBe(true);
    // Spent: the next request gets a new one.
    const next = (await passkeys.approvalOptions(ALICE.ownerId, 'ticket-1'))!;
    expect(next.challenge).not.toBe(first.challenge);
  });

  it('refuses an answer given twice', async () => {
    const { register, passkeys } = setup();
    const { device } = await register();
    const options = (await passkeys.approvalOptions(ALICE.ownerId, 'ticket-1'))!;
    const answer = JSON.stringify(device.get(options, { origin: ORIGIN }));
    expect(await passkeys.verifyApproval(ALICE.ownerId, 'ticket-1', answer)).toBe(true);
    expect(await passkeys.verifyApproval(ALICE.ownerId, 'ticket-1', answer)).toBe(false);
  });

  it('refuses an answer made for another change', async () => {
    const { register, passkeys } = setup();
    const { device } = await register();
    const forOne = (await passkeys.approvalOptions(ALICE.ownerId, 'ticket-1'))!;
    await passkeys.approvalOptions(ALICE.ownerId, 'ticket-2');
    const answer = JSON.stringify(device.get(forOne, { origin: ORIGIN }));
    expect(await passkeys.verifyApproval(ALICE.ownerId, 'ticket-2', answer)).toBe(false);
  });

  it("refuses another person's passkey, however genuine", async () => {
    const { register, approve } = setup();
    await register(ALICE);
    const { device: bobs } = await register(BOB);
    expect(await approve('ticket-1', bobs, { owner: ALICE.ownerId })).toBe(false);
  });

  it('refuses an answer from another site, or without a face or PIN check', async () => {
    const { register, approve } = setup();
    const { device } = await register();
    expect(await approve('ticket-1', device, { origin: 'https://evil.example' })).toBe(false);
    expect(await approve('ticket-2', device, { userVerified: false })).toBe(false);
  });

  it('refuses a passkey whose counter went backwards, as a copy would', async () => {
    const { register, approve } = setup();
    const { device } = await register();
    device.counter = 5;
    expect(await approve('ticket-1', device)).toBe(true);
    device.counter = 3;
    expect(await approve('ticket-2', device)).toBe(false);
  });

  it('refuses after the challenge expired', async () => {
    const { register, passkeys, clock } = setup();
    const { device } = await register();
    const options = (await passkeys.approvalOptions(ALICE.ownerId, 'ticket-1'))!;
    clock.now += 5 * 60 * 1000 + 1;
    const answer = JSON.stringify(device.get(options, { origin: ORIGIN }));
    expect(await passkeys.verifyApproval(ALICE.ownerId, 'ticket-1', answer)).toBe(false);
  });

  it('refuses a passkey removed between the question and the answer', async () => {
    const { register, passkeys, store, clock } = setup();
    const { device } = await register();
    const options = (await passkeys.approvalOptions(ALICE.ownerId, 'ticket-1'))!;
    await store.removeAll(ALICE.ownerId, new Date(clock.now));
    const answer = JSON.stringify(device.get(options, { origin: ORIGIN }));
    expect(await passkeys.verifyApproval(ALICE.ownerId, 'ticket-1', answer)).toBe(false);
  });
});

describe('replacing and turning off passkeys', () => {
  it('replaces the passkeys with the new one in one step, so there is never none', async () => {
    const { register, passkeys, link, store } = setup();
    await register(ALICE, new SoftPasskey(), 'Lost phone');
    const op = (await passkeys.readLink(['add', 'replace'], await link('replace')))!;
    expect(op.kind).toBe('replace');
    const device = new SoftPasskey();
    const created = device.create(await passkeys.registrationOptions(op), { origin: ORIGIN });
    expect(await passkeys.register(op, JSON.stringify(created), 'New phone')).toEqual({
      ok: true,
      label: 'New phone',
    });
    expect((await store.list(ALICE.ownerId)).map((p) => p.label)).toEqual(['New phone']);
  });

  it('lets a device that holds an old passkey make the replacement', async () => {
    const { register, passkeys, link } = setup();
    await register();
    const add = (await passkeys.readLink(['add'], await link('add')))!;
    expect((await passkeys.registrationOptions(add)).excludeCredentials).toHaveLength(1);
    const replace = (await passkeys.readLink(['replace'], await link('replace')))!;
    expect((await passkeys.registrationOptions(replace)).excludeCredentials).toEqual([]);
  });

  it('keeps the old passkeys when the new one is not accepted', async () => {
    const { register, passkeys, link, store } = setup();
    await register(ALICE, new SoftPasskey(), 'Old');
    const op = (await passkeys.readLink(['add', 'replace'], await link('replace')))!;
    const elsewhere = new SoftPasskey().create(await passkeys.registrationOptions(op), {
      origin: 'https://evil.example',
    });
    expect((await passkeys.register(op, JSON.stringify(elsewhere), 'New')).ok).toBe(false);
    expect((await store.list(ALICE.ownerId)).map((p) => p.label)).toEqual(['Old']);
  });

  it("removes the person's passkeys, once per link", async () => {
    const { register, passkeys, link } = setup();
    await register();
    const reset = (await passkeys.readLink(['off'], await link('off')))!;
    expect((await passkeys.passkeysOf(reset)).map((p) => p.label)).toEqual(['MacBook']);
    expect(await passkeys.turnOff(reset)).toEqual({ ok: true, removed: 1 });
    expect(await passkeys.required(ALICE.ownerId)).toBe(false);
    // A new passkey is safe from the same link used again.
    await register(ALICE, new SoftPasskey(), 'Phone');
    expect(await passkeys.turnOff(reset)).toEqual({
      ok: false,
      reason: 'This link has been used. Nothing was removed.',
    });
    expect(await passkeys.required(ALICE.ownerId)).toBe(true);
  });
});

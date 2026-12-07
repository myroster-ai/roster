/**
 * Passkeys that approve changes.
 *
 * WHY. An assistant that can read a person's Roster API token (it sits in the
 * client's configuration, which a coding assistant can open) could approve its
 * own changes: on the approval page, which accepts the token, and in the
 * prompt, which an assistant running its own MCP client can answer itself. A
 * passkey's private key cannot be read: it stays in the device's secure
 * hardware or the person's password manager, and every use asks for their
 * face, finger or device PIN.
 *
 * WHAT CHANGES FOR SOMEONE WHO REGISTERS ONE. Every change they would have
 * approved, a write, `roster_call`, or a change to an account, goes to the
 * approval page, and the page asks for the passkey. Their token, a remembered
 * browser and the prompt no longer approve anything. Registering the passkey is
 * the whole opt-in; with none registered, nothing changes. See write-gate.ts
 * for where a change is sent, and approval-routes.ts for the page.
 *
 * WHO CAN REGISTER OR REMOVE ONE. Only someone holding a link the operator
 * made with `roster passkey <name>` (`--reset`, `--off`), which needs this Roster's
 * sign-in key. Not the API token: an assistant holding the token could
 * otherwise register a passkey of its own (software can act as an
 * authenticator) before the person did and approve everything from then on,
 * or remove the person's and go back to approving with the token. A link is
 * signed, lasts fifteen minutes and works once: an "add" or "replace" link
 * registers one passkey (the store refuses its id a second time), and an "off"
 * link removes the person's passkeys once (the store records it in the audit
 * log). A lost passkey is replaced, never just removed: removing would put the
 * person back on token approval until they registered a new one, and an
 * assistant holding the token could use that window (to trust every account,
 * say). Making a
 * link needs no database, so the operator can make one anywhere the three
 * settings it reads are available (see docs/deployment.md).
 *
 * CHALLENGES. Each request for a passkey carries a fresh random challenge, kept
 * here for five minutes and spent on first use, so a captured response cannot
 * be replayed. For an approval it is kept under the change's ticket: a passkey
 * response approves the change it was asked for and no other.
 */

import { hkdfSync, randomBytes } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import {
  PasskeyAlreadyRegisteredError,
  PasskeyLinkUsedError,
  type PasskeyStore,
  type StoredPasskey,
} from '@roster/db';
import type { TokenEntry } from './token-auth.js';
import { withoutInvisible } from './text.js';

/** How long an operator's link works. */
export const LINK_TTL_MS = 15 * 60 * 1000;
/** How long the browser has to answer one request for a passkey. */
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** The longest passkey name, as the table allows. */
export const MAX_LABEL_CHARS = 60;
/** A passkey response is a few hundred bytes; anything far larger is not one. */
const MAX_RESPONSE_CHARS = 16 * 1024;

const RP_NAME = 'Roster';

/**
 * What an operator's link does: register a passkey ("add"), register one and
 * remove the person's others in the same step ("replace", for a lost one), or
 * remove them all and end passkey approval ("off").
 */
export type LinkKind = 'add' | 'replace' | 'off';

/** The page each kind of link opens, and the query parameter it carries its token in. */
export const LINK_PAGE: Record<LinkKind, { path: string; param: string }> = {
  add: { path: '/passkeys/add', param: 'e' },
  replace: { path: '/passkeys/add', param: 'e' },
  off: { path: '/passkeys/off', param: 'r' },
};

/** The `use` claim of each kind, so one kind is never read as another. */
const LINK_USE: Record<LinkKind, string> = {
  add: 'passkey-add',
  replace: 'passkey-replace',
  off: 'passkey-off',
};

/** The key for operator links, derived from ROSTER_SIGN_IN_KEY for this use only. */
function linkKey(signInKey: Uint8Array): Uint8Array {
  return new Uint8Array(
    hkdfSync('sha256', signInKey, new Uint8Array(0), 'roster:passkeys:v1:operator-link', 32),
  );
}

/**
 * A link that registers a passkey for `entry`, replaces theirs, or removes
 * them (see LinkKind).
 *
 * Made by the operator's `roster passkey <name>` command with the sign-in key
 * the server has. Nothing is stored when it is made: the link is signed, and
 * its id is what the store keeps once it has been used.
 */
export async function makeOperatorLink(
  kind: LinkKind,
  opts: { signInKey: Uint8Array; publicOrigin: string; entry: TokenEntry; now?: () => number },
): Promise<{ url: string; expiresInMinutes: number }> {
  const origin = new URL(opts.publicOrigin).origin;
  const nowSeconds = Math.floor((opts.now ?? Date.now)() / 1000);
  const token = await new SignJWT({ use: LINK_USE[kind] })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(origin)
    .setSubject(opts.entry.name)
    .setJti(randomBytes(16).toString('base64url'))
    .setIssuedAt(nowSeconds)
    .setExpirationTime(nowSeconds + LINK_TTL_MS / 1000)
    .sign(linkKey(opts.signInKey));
  return {
    url: `${origin}${LINK_PAGE[kind].path}?${LINK_PAGE[kind].param}=${token}`,
    expiresInMinutes: LINK_TTL_MS / 60_000,
  };
}

/** A genuine, current operator link: what it does, whose it is, and its id. */
export interface OperatorLink {
  kind: LinkKind;
  entry: TokenEntry;
  id: string;
}

export type RegisterResult = { ok: true; label: string } | { ok: false; reason: string };
export type OffResult = { ok: true; removed: number } | { ok: false; reason: string };

export interface ApproverPasskeysOptions {
  store: PasskeyStore;
  /** This Roster's public origin. The passkey is bound to its host name. */
  publicOrigin: string;
  /** ROSTER_SIGN_IN_KEY. */
  signInKey: Uint8Array;
  entries: readonly TokenEntry[];
  now?: () => number;
  /** One line per event worth logging. Never a key, never a response. */
  onEvent?: (line: string) => void;
}

interface Challenge {
  value: string;
  expiresAt: number;
  /** For an approval: the options it was given out with, to give out again. */
  options?: PublicKeyCredentialRequestOptionsJSON;
}

export class ApproverPasskeys {
  readonly publicOrigin: string;
  /** The relying party: this Roster's host name, which a passkey is bound to. */
  readonly rpID: string;
  private readonly store: PasskeyStore;
  private readonly key: Uint8Array;
  private readonly entries: readonly TokenEntry[];
  private readonly now: () => number;
  private readonly onEvent: (line: string) => void;
  private readonly challenges = new Map<string, Challenge>();

  constructor(opts: ApproverPasskeysOptions) {
    const url = new URL(opts.publicOrigin);
    this.publicOrigin = url.origin;
    this.rpID = url.hostname;
    this.store = opts.store;
    this.key = linkKey(opts.signInKey);
    this.entries = opts.entries;
    this.now = opts.now ?? Date.now;
    this.onEvent = opts.onEvent ?? (() => {});
  }

  /** Whether this person approves only with a passkey. */
  required(ownerId: string): Promise<boolean> {
    return this.store.hasAny(ownerId);
  }

  /** An operator's link of one of these kinds, if it is genuine and current. */
  async readLink(
    kinds: readonly LinkKind[],
    token: string | undefined,
  ): Promise<OperatorLink | undefined> {
    if (!token || token.length > 2048) return undefined;
    let payload;
    try {
      ({ payload } = await jwtVerify(token, this.key, {
        algorithms: ['HS256'],
        issuer: this.publicOrigin,
        currentDate: new Date(this.now()),
        requiredClaims: ['sub', 'exp', 'jti', 'use'],
      }));
    } catch {
      return undefined;
    }
    const kind = kinds.find((k) => LINK_USE[k] === payload.use);
    if (!kind || typeof payload.jti !== 'string') return undefined;
    // A person taken out of ROSTER_TOKENS since the link was made gets nothing.
    const entry = this.entries.find((candidate) => candidate.name === payload.sub);
    return entry ? { kind, entry, id: payload.jti } : undefined;
  }

  /** What the browser needs to create a passkey for this link. */
  async registrationOptions(link: OperatorLink): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const existing = await this.store.list(link.entry.ownerId);
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: this.rpID,
      userName: link.entry.name,
      userDisplayName: `${link.entry.name} (Roster)`,
      // Stable per person, so the device files this passkey under the same
      // account as their others. A device that already holds a live one is
      // refused by `excludeCredentials` below; one left behind by a reset is
      // replaced.
      userID: new TextEncoder().encode(link.entry.ownerId),
      attestationType: 'none',
      // A device that already holds one of them would refuse to make another,
      // which is right when adding one and wrong when replacing: the point of
      // replacing may be a passkey the person still has but no longer trusts.
      excludeCredentials:
        link.kind === 'replace'
          ? []
          : existing.map((p) => ({ id: p.credentialId, transports: p.transports })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      timeout: CHALLENGE_TTL_MS,
    });
    this.keepChallenge(`enroll:${link.id}`, options.challenge);
    return options;
  }

  /** Check the browser's new passkey against the challenge, and keep it. */
  async register(link: OperatorLink, response: string, label: string): Promise<RegisterResult> {
    const expected = this.takeChallenge(`enroll:${link.id}`);
    const parsed = parseResponse<RegistrationResponseJSON>(response);
    if (!expected || !parsed) return { ok: false, reason: 'The passkey request expired.' };
    const name = cleanLabel(label);
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: parsed,
        expectedChallenge: expected,
        expectedOrigin: this.publicOrigin,
        expectedRPID: this.rpID,
        requireUserVerification: true,
      });
    } catch {
      verification = undefined;
    }
    if (!verification?.verified) {
      this.onEvent(`passkeys: a passkey for ${link.entry.name} did not verify; not kept`);
      return { ok: false, reason: 'The passkey could not be verified.' };
    }
    const { credential } = verification.registrationInfo;
    try {
      await this.store.add(
        {
          ownerId: link.entry.ownerId,
          credentialId: credential.id,
          publicKey: Buffer.from(credential.publicKey).toString('base64url'),
          signCount: credential.counter,
          transports: credential.transports ?? [],
          label: name,
          enrollmentId: link.id,
        },
        { replace: link.kind === 'replace' },
      );
    } catch (err) {
      if (err instanceof PasskeyLinkUsedError) {
        return {
          ok: false,
          reason:
            'This link has been used. If it was not you who used it, ask whoever runs ' +
            'Roster to replace your passkeys.',
        };
      }
      if (err instanceof PasskeyAlreadyRegisteredError) {
        return { ok: false, reason: 'This passkey is registered already.' };
      }
      throw err;
    }
    this.onEvent(
      link.kind === 'replace'
        ? `passkeys: ${link.entry.name} replaced their passkeys with "${name}"`
        : `passkeys: ${link.entry.name} registered a passkey ("${name}")`,
    );
    return { ok: true, label: name };
  }

  /** The person's passkeys, as a link's page lists them. */
  passkeysOf(link: OperatorLink): Promise<StoredPasskey[]> {
    return this.store.list(link.entry.ownerId);
  }

  /**
   * Remove all of the person's passkeys, which ends passkey approval for
   * them; once per link. A change already waiting for a passkey still needs
   * one (write-approvals.ts), so turning it off does not unlock those.
   */
  async turnOff(link: OperatorLink): Promise<OffResult> {
    let removed: number;
    try {
      removed = await this.store.removeAll(link.entry.ownerId, new Date(this.now()), link.id);
    } catch (err) {
      if (err instanceof PasskeyLinkUsedError) {
        return { ok: false, reason: 'This link has been used. Nothing was removed.' };
      }
      throw err;
    }
    this.onEvent(
      `passkeys: passkey approval turned off for ${link.entry.name} (${removed} removed)`,
    );
    return { ok: true, removed };
  }

  /**
   * What the browser needs to ask for a passkey to decide the change `ticket`.
   * Undefined when the person has no passkey.
   */
  async approvalOptions(
    ownerId: string,
    ticket: string,
  ): Promise<PublicKeyCredentialRequestOptionsJSON | undefined> {
    // While one is live for this change, it is the one given out: a page
    // asking again (or anyone else holding the ticket) must not replace the
    // challenge the person is answering.
    const key = `approve:${ticket}`;
    const live = this.challenges.get(key);
    if (live?.options && live.expiresAt > this.now()) return live.options;
    const passkeys = await this.store.list(ownerId);
    if (passkeys.length === 0) return undefined;
    const options = await generateAuthenticationOptions({
      rpID: this.rpID,
      allowCredentials: passkeys.map((p) => ({ id: p.credentialId, transports: p.transports })),
      userVerification: 'required',
      timeout: CHALLENGE_TTL_MS,
    });
    this.keepChallenge(key, options.challenge, options);
    return options;
  }

  /**
   * Whether `response` is one of this person's passkeys answering the
   * challenge made for `ticket`, with their face, finger or PIN.
   *
   * The challenge is spent either way. The passkey must be the owner's own:
   * someone else's, however valid, decides nothing here.
   */
  async verifyApproval(ownerId: string, ticket: string, response: string): Promise<boolean> {
    const expected = this.takeChallenge(`approve:${ticket}`);
    const parsed = parseResponse<AuthenticationResponseJSON>(response);
    if (!expected || !parsed) return false;
    const passkey = (await this.store.list(ownerId)).find((p) => p.credentialId === parsed.id);
    if (!passkey) {
      this.onEvent(`passkeys: a passkey that is not the owner's was offered for a change; refused`);
      return false;
    }
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response: parsed,
        expectedChallenge: expected,
        expectedOrigin: this.publicOrigin,
        expectedRPID: this.rpID,
        credential: {
          id: passkey.credentialId,
          publicKey: new Uint8Array(Buffer.from(passkey.publicKey, 'base64url')),
          counter: passkey.signCount,
          transports: passkey.transports,
        },
        requireUserVerification: true,
      });
    } catch {
      // A bad signature, a wrong origin, a counter that went backwards (a
      // cloned authenticator) all land here.
      verification = undefined;
    }
    if (!verification?.verified) {
      this.onEvent(`passkeys: a passkey response for a change did not verify; refused`);
      return false;
    }
    // A passkey removed in the meantime is not counted as used, and decides nothing.
    return this.store.recordUse(
      ownerId,
      passkey.credentialId,
      verification.authenticationInfo.newCounter,
      new Date(this.now()),
    );
  }

  private keepChallenge(
    key: string,
    value: string,
    options?: PublicKeyCredentialRequestOptionsJSON,
  ): void {
    const now = this.now();
    for (const [k, c] of this.challenges) if (c.expiresAt <= now) this.challenges.delete(k);
    this.challenges.set(key, { value, expiresAt: now + CHALLENGE_TTL_MS, options });
  }

  /** Single use: a challenge is gone once it has been read. */
  private takeChallenge(key: string): string | undefined {
    const hit = this.challenges.get(key);
    this.challenges.delete(key);
    return hit && hit.expiresAt > this.now() ? hit.value : undefined;
  }
}

/** A passkey's name as shown and stored: one line, visible characters, 60 at most. */
export function cleanLabel(label: string): string {
  const text = Array.from(
    withoutInvisible(label)
      .replace(/[\s\p{Cc}]+/gu, ' ')
      .trim(),
  );
  return text.length === 0 ? 'Passkey' : text.slice(0, MAX_LABEL_CHARS).join('');
}

/** The browser's JSON, if it is an object with an id; the library checks the rest. */
function parseResponse<T extends { id: string }>(raw: string): T | undefined {
  if (raw.length === 0 || raw.length > MAX_RESPONSE_CHARS) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return undefined;
    return typeof (value as { id?: unknown }).id === 'string' ? (value as T) : undefined;
  } catch {
    return undefined;
  }
}

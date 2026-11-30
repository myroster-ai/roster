/**
 * Browser sign-in, for an app that cannot be handed a token.
 *
 * Claude Code and Cursor read an API token from a settings file. The Claude
 * desktop and web apps and ChatGPT cannot: they connect from their makers'
 * servers and sign in the OAuth way only. They send the person to a page, get a code back, and
 * trade the code for tokens. This module is Roster's side of that exchange.
 *
 * What a person does: paste their Roster API token into Roster's own page,
 * once. What the app gets: an access token that lasts an hour, and a refresh
 * token that renews it until the sign-in ends.
 *
 * Five properties are deliberate, and each closes a specific failure:
 *
 *  1. THE API TOKEN STAYS THE ONLY IDENTITY. Signing in proves that a person
 *     holds one of the tokens in `ROSTER_TOKENS`, and the owner is the owner of
 *     that token. There is no second list of people, and nothing an app sends
 *     can name an owner.
 *
 *  2. A SIGN-IN NEVER OUTLIVES THE TOKEN IT WAS MADE WITH. Every token issued
 *     here carries a fingerprint of that person's entry in `ROSTER_TOKENS`.
 *     Replace or remove the entry and everything issued from it is refused from
 *     the next start on. Locking a person out stays one action, not two.
 *
 *  3. NOTHING IS STORED. Issued tokens are signed, not remembered: a restart
 *     signs nobody out, and there is no table of sessions to protect or to
 *     leak. The price is stated here so that nobody has to discover it: one
 *     sign-in cannot be ended on its own (replace the person's API token), and
 *     a refresh token is not swapped for a new one each time it is used,
 *     because there is no record to cross the old one off. A fixed end bounds
 *     both: after `SIGN_IN_DAYS` the person signs in again.
 *
 *  4. THE CODE CAN ONLY BE SENT TO A KNOWN APP, OR TO THIS COMPUTER. An app
 *     is "registered" by the address the person is sent back to. Claude's and
 *     ChatGPT's are fixed in this file. A desktop app (Codex, an editor) is
 *     sent back to a port on the person's own computer (RFC 8252 §7.3), and
 *     any such address is accepted: a code sent there reaches only a program
 *     on the computer of whoever signed in, so a stranger's fake app cannot
 *     collect it. Registration is open to anyone, as these apps require, and
 *     it cannot add any other address: an app that returns elsewhere is
 *     refused.
 *
 *  5. THE SIGNING KEY IS ITS OWN SECRET. `ROSTER_SIGN_IN_KEY`, never the vault
 *     key, so that a mistake here cannot reach the stored provider tokens and
 *     replacing it signs everybody out without touching one account.
 *
 * The one short-lived thing that IS remembered, in memory only: a code on its
 * way back to the app (one minute, one use). Losing it in a restart costs one
 * click. An open sign-in page is not remembered at all: its form carries the
 * app's request, signed by this Roster, and the signature expires after ten
 * minutes. A stranger who opens pages by the thousand therefore fills nothing
 * and pushes nobody else's page out.
 */

import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { SignJWT, errors as joseErrors, jwtVerify } from 'jose';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidTargetError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  OAuthClientInformationFull,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  UnauthenticatedError,
  bearerTokenFrom,
  type OwnerResolver,
  type OwnerResolverKind,
} from './auth.js';
import { matchToken, type TokenEntry } from './token-auth.js';

/** Where Claude's apps receive the code. From Anthropic's connector documentation. */
export const CLAUDE_RETURN_ADDRESS = 'https://claude.ai/api/mcp/auth_callback';

/**
 * Where ChatGPT receives the code. From OpenAI's Apps SDK documentation, which
 * gives this one address to servers that name themselves in the answer
 * (RFC 9207, see `submit`); servers that do not are sent a different address
 * for every connector, which no fixed list could hold.
 */
export const CHATGPT_RETURN_ADDRESS = 'https://chatgpt.com/connector_platform_oauth_redirect';

/**
 * Claude's apps.
 *
 * A public client: it has no secret, because a secret given to anyone who asks
 * protects nothing. What protects the exchange is that the code only travels to
 * the address below, and that only the app that started the sign-in can trade
 * it in (PKCE).
 *
 * The id is a constant so that it also works typed by hand: Claude's connector
 * form has a field for a client id, for servers that do not register apps
 * automatically.
 */
export const CLAUDE_APPS: OAuthClientInformationFull = {
  client_id: 'claude',
  client_name: 'Claude',
  redirect_uris: [CLAUDE_RETURN_ADDRESS],
  token_endpoint_auth_method: 'none',
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
};

/** ChatGPT. The same kind of public client as Claude's, for the same reasons. */
export const CHATGPT: OAuthClientInformationFull = {
  ...CLAUDE_APPS,
  client_id: 'chatgpt',
  client_name: 'ChatGPT',
  redirect_uris: [CHATGPT_RETURN_ADDRESS],
};

/**
 * Every app this Roster signs in. Adding one is a line here, and needs a fixed
 * return address that its maker documents: the address is the whole check.
 */
export const SIGN_IN_APPS: readonly OAuthClientInformationFull[] = [CLAUDE_APPS, CHATGPT];

/**
 * Hosts on the person's own computer, where a desktop app listens for the code
 * (RFC 8252 §7.3). `localhost` is in the list because editors use it, although
 * the RFC prefers the address.
 */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]', 'localhost']);

/** Origins the sign-in page's form may lead to for a desktop app: those hosts, any port. */
export const LOOPBACK_ORIGINS = ['http://127.0.0.1:*', 'http://localhost:*', 'http://[::1]:*'];

/** How a desktop app's client id starts. Claude's and ChatGPT's never do. */
const DESKTOP_PREFIX = 'desktop.';
const MAX_DESKTOP_ADDRESSES = 5;
const MAX_ADDRESS_LENGTH = 512;
const MAX_APP_NAME_LENGTH = 40;

/**
 * True for an address on the person's own computer: plain http (nothing on the
 * way to encrypt against), one of the loopback hosts, any port and path, and
 * no user name or fragment.
 */
export function isLoopbackAddress(address: string): boolean {
  if (address.length > MAX_ADDRESS_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  return (
    url.protocol === 'http:' &&
    LOOPBACK_HOSTS.has(url.hostname) &&
    url.username === '' &&
    url.password === '' &&
    url.hash === ''
  );
}

/**
 * Where the person is sent back to, as the sign-in page says it. A desktop
 * app's address is a port number nobody recognises, so it is described as what
 * it is. Its name is one it chose itself, so it is shown as a claim: an app may
 * call itself "claude.ai", and the page must not repeat that as a fact.
 */
export function returnLabel(address: string, appName?: string): string {
  if (!isLoopbackAddress(address)) return hostOf(address);
  return appName
    ? `an app on this computer that calls itself “${appName}”`
    : 'an app on this computer';
}

/** A name an app gave itself, made safe to show: one line, short, never empty. */
function appNameOf(raw: unknown): string {
  const name =
    typeof raw === 'string' ? raw.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim() : '';
  if (name.length === 0) return 'A desktop app';
  return name.length > MAX_APP_NAME_LENGTH ? `${name.slice(0, MAX_APP_NAME_LENGTH)}…` : name;
}

/** How long a sign-in lasts. Fixed from the moment of signing in: using it does not extend it. */
export const SIGN_IN_DAYS = 90;
const SIGN_IN_SECONDS = SIGN_IN_DAYS * 24 * 60 * 60;

/** How long an access token lasts before the app has to renew it. */
export const ACCESS_TOKEN_SECONDS = 60 * 60;

/** How long an open sign-in page stays usable. */
export const PAGE_TTL_MS = 10 * 60 * 1000;
const PAGE_TTL_SECONDS = PAGE_TTL_MS / 1000;

/** How long the app has to trade a code in. It does so within a second or two. */
export const CODE_TTL_MS = 60 * 1000;

/**
 * The longest `state` a sign-in accepts. The app chooses it and Roster only
 * hands it back, but it travels inside the page's form and the address the
 * person is sent back to, so a stranger must not be able to make it large.
 * Claude sends 43 characters.
 */
export const MAX_STATE_LENGTH = 512;

/** An S256 challenge: a SHA-256 in base64url, always exactly 43 characters. */
const CHALLENGE_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/**
 * What each signing key is for: the two tokens an app holds, the sign-in
 * page's form, and a desktop app's client id.
 */
type KeyUse = 'access' | 'refresh' | 'page' | 'client';
type TokenUse = Exclude<KeyUse, 'page' | 'client'>;

/** The app's request, as the sign-in page's form carries it. */
interface OpenPage {
  clientId: string;
  returnAddress: string;
  codeChallenge: string;
  state?: string;
}

interface IssuedCode {
  clientId: string;
  returnAddress: string;
  codeChallenge: string;
  entry: TokenEntry;
  expiresAt: number;
  /** Set when the app starts to trade the code in. A second start is refused. */
  redeeming: boolean;
}

/** What a verified token says. */
interface Grant {
  entry: TokenEntry;
  clientId: string;
  /** When the sign-in ends, in seconds since the epoch. */
  end: number;
  /** When this token ends, in seconds since the epoch. */
  expiresAt: number;
}

export interface BeginSignIn {
  clientId: string;
  returnAddress: string;
  codeChallenge: string;
  state?: string;
  resource?: URL;
}

export type SubmitResult =
  | { kind: 'signed-in'; redirectTo: string }
  | { kind: 'wrong-token'; returnsTo: string }
  | { kind: 'expired' };

export interface BrowserSignInOptions {
  /** This Roster as an issuer of tokens: its public address, e.g. `https://roster.example.com/`. */
  issuer: string;
  /** What the tokens are for: the MCP address, e.g. `https://roster.example.com/mcp`. */
  resource: string;
  /** 32 random bytes, from `ROSTER_SIGN_IN_KEY`. */
  key: Uint8Array;
  /** The same entries the API-token check uses. */
  entries: readonly TokenEntry[];
  now?: () => number;
  /** One line per event worth a log entry. Never contains a token or a code. */
  onEvent?: (line: string) => void;
}

/** Why a token issued here was refused. The message is safe to log. */
class Refused extends Error {}

/**
 * Ties a sign-in to one entry of `ROSTER_TOKENS`.
 *
 * Built from the stored hash, so it changes when the person's token is
 * replaced. The hash is not a secret (token-auth.ts, property 1) and neither is
 * this.
 */
export function fingerprintOf(entry: TokenEntry): string {
  return createHash('sha256')
    .update('roster:sign-in:v1:entry:')
    .update(entry.hash)
    .digest('base64url')
    .slice(0, 22);
}

/**
 * A separate key for each kind of token.
 *
 * With one key, the only thing keeping a refresh token (or a sign-in page's
 * form, which anyone can obtain) from being accepted as an access token would
 * be a field inside it. With one key each, it does not verify at all.
 */
function keyFor(key: Uint8Array, use: KeyUse): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', key, new Uint8Array(0), `roster:sign-in:v1:${use}`, 32));
}

function hashOf(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}

/** The host a person is sent back to, for showing on the page and in the log. */
export function hostOf(address: string): string {
  try {
    // A host from a stranger's request goes into a log line, so it is cut
    // short: for a scheme other than http(s) the URL parser keeps any length.
    const host = new URL(address).host;
    return host.length > 80 ? `${host.slice(0, 80)}…` : host;
  } catch {
    return 'an unknown address';
  }
}

/**
 * A return address with this Roster's name on it (RFC 9207): the `iss` an app
 * checks to know which server answered, so that a code from one server cannot
 * be passed off as another's. It is written exactly as the metadata document
 * writes `issuer`, because the app compares the two as strings. ChatGPT
 * requires it for its fixed return address.
 */
export function withIssuer(address: string, issuer: string): string {
  const to = new URL(address);
  to.searchParams.set('iss', new URL(issuer).href);
  return to.href;
}

/** Compare two resource addresses the way RFC 8707 means: ignoring a fragment and one trailing slash. */
function sameResource(a: string, b: string): boolean {
  const tidy = (raw: string): string => raw.replace(/#.*$/, '').replace(/\/$/, '');
  return tidy(a) === tidy(b);
}

export class BrowserSignIn {
  readonly issuer: string;
  readonly resource: string;

  private readonly entries: readonly TokenEntry[];
  private readonly keys: Record<KeyUse, Uint8Array>;
  private readonly now: () => number;
  private readonly onEvent: (line: string) => void;
  private readonly codes = new Map<string, IssuedCode>();

  constructor(opts: BrowserSignInOptions) {
    if (opts.key.length !== 32) throw new Error('BrowserSignIn needs a 32-byte key');
    if (opts.entries.length === 0) throw new Error('BrowserSignIn needs at least one token entry');
    this.issuer = opts.issuer;
    this.resource = opts.resource;
    this.entries = opts.entries;
    this.keys = {
      access: keyFor(opts.key, 'access'),
      refresh: keyFor(opts.key, 'refresh'),
      page: keyFor(opts.key, 'page'),
      client: keyFor(opts.key, 'client'),
    };
    this.now = opts.now ?? (() => Date.now());
    this.onEvent = opts.onEvent ?? (() => {});
  }

  /**
   * The apps this Roster knows: the fixed list above, and desktop apps that
   * return to this computer. Registering cannot add any other address.
   *
   * These apps register themselves again on every new connection. A server
   * that kept each registration would collect them without end, so nothing is
   * kept. An app that returns to a known address is given that app's fixed
   * client (RFC 7591 §3.2.1 allows one id for many instances of the same app).
   * A desktop app is given an id that carries its own name and addresses,
   * signed by this Roster, so reading it back needs no record either.
   */
  readonly clientsStore: OAuthRegisteredClientsStore = {
    getClient: (clientId) =>
      SIGN_IN_APPS.find((app) => app.client_id === clientId) ?? this.desktopClientFor(clientId),
    registerClient: (asked) => {
      const app = SIGN_IN_APPS.find((known) =>
        known.redirect_uris.some((uri) => asked.redirect_uris.includes(uri)),
      );
      // The answer lists the one address that is registered, whatever else was
      // asked for. Anything else is refused again when the sign-in starts.
      if (app) return app;

      const addresses = asked.redirect_uris;
      if (
        addresses.length > 0 &&
        addresses.length <= MAX_DESKTOP_ADDRESSES &&
        addresses.every(isLoopbackAddress)
      ) {
        const client = this.desktopClient(appNameOf(asked.client_name), addresses);
        this.onEvent(`sign-in: registered ${client.client_name}, a desktop app on this computer`);
        return client;
      }

      const hosts = addresses.slice(0, 3).map(hostOf).join(', ') || 'no address';
      this.onEvent(`sign-in: refused to register an app that returns to ${hosts}`);
      throw new InvalidClientMetadataError(
        `This Roster signs in Claude, ChatGPT and desktop apps only. redirect_uris must ` +
          `include ${SIGN_IN_APPS.flatMap((known) => known.redirect_uris).join(' or ')}, or ` +
          `be addresses on this computer (http://127.0.0.1:<port>/…).`,
      );
    },
  };

  /** A desktop app's client, with an id that carries its name and addresses. */
  private desktopClient(name: string, addresses: string[]): OAuthClientInformationFull {
    const body = Buffer.from(JSON.stringify({ n: name, r: addresses }), 'utf8').toString(
      'base64url',
    );
    return this.desktopClientInfo(`${DESKTOP_PREFIX}${body}.${this.desktopMac(body)}`, name, [
      ...addresses,
    ]);
  }

  /** Read a desktop app's client back from its id, if this Roster signed it. */
  private desktopClientFor(clientId: string): OAuthClientInformationFull | undefined {
    if (!clientId.startsWith(DESKTOP_PREFIX) || clientId.length > 4096) return undefined;
    const [body, mac, ...rest] = clientId.slice(DESKTOP_PREFIX.length).split('.');
    if (!body || !mac || rest.length > 0) return undefined;
    const expected = Buffer.from(this.desktopMac(body));
    const given = Buffer.from(mac);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      return undefined;
    }
    const { n, r } = (parsed ?? {}) as { n?: unknown; r?: unknown };
    if (typeof n !== 'string' || !Array.isArray(r) || r.length === 0) return undefined;
    if (!r.every((address) => typeof address === 'string' && isLoopbackAddress(address))) {
      return undefined;
    }
    return this.desktopClientInfo(clientId, n, r as string[]);
  }

  private desktopMac(body: string): string {
    return createHmac('sha256', this.keys.client)
      .update(`${DESKTOP_PREFIX}${body}`)
      .digest()
      .subarray(0, 16)
      .toString('base64url');
  }

  private desktopClientInfo(
    clientId: string,
    name: string,
    addresses: string[],
  ): OAuthClientInformationFull {
    return {
      client_id: clientId,
      client_name: name,
      redirect_uris: addresses,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    };
  }

  /** Where an app with no credentials learns how to sign in (RFC 9728). */
  get resourceMetadataUrl(): string {
    const url = new URL(this.resource);
    return `${url.origin}/.well-known/oauth-protected-resource${url.pathname}`;
  }

  /**
   * Open a sign-in page for a request the HTTP layer has already checked: the
   * app is known and the return address is its registered one.
   *
   * Returns the value the page's form sends back: the request itself, signed
   * and expiring, so the form cannot be edited into a different request and
   * nothing has to be kept here while the person finds their token.
   */
  async begin(request: BeginSignIn): Promise<string> {
    if (request.resource && !sameResource(request.resource.href, this.resource)) {
      throw new InvalidTargetError(`This Roster issues tokens for ${this.resource} only.`);
    }
    if (!CHALLENGE_SHAPE.test(request.codeChallenge)) {
      throw new InvalidRequestError('code_challenge is not an S256 challenge.');
    }
    if (request.state !== undefined && request.state.length > MAX_STATE_LENGTH) {
      throw new InvalidRequestError(`state is longer than ${MAX_STATE_LENGTH} characters.`);
    }
    const nowSeconds = Math.floor(this.now() / 1000);
    return new SignJWT({
      use: 'page',
      cid: request.clientId,
      ret: request.returnAddress,
      cc: request.codeChallenge,
      ...(request.state !== undefined ? { st: request.state } : {}),
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(this.issuer)
      .setAudience(this.resource)
      .setIssuedAt(nowSeconds)
      .setExpirationTime(nowSeconds + PAGE_TTL_SECONDS)
      .sign(this.keys.page);
  }

  /** Where an open page sends the person afterwards, or undefined if it is not open. */
  async returnsTo(pageId: string): Promise<string | undefined> {
    const page = await this.openPage(pageId);
    return page ? returnLabel(page.returnAddress) : undefined;
  }

  /**
   * A person submitted the page with a token.
   *
   * The token is checked exactly as it is on a request (`matchToken`). On
   * success a code is on its way: the address returned carries it, and nothing
   * else does. The same page can be submitted again while it is open, so a
   * double click still ends at the app; every code needs the right token and
   * can only be traded by the app holding the PKCE verifier.
   */
  async submit(pageId: string, token: string): Promise<SubmitResult> {
    const page = await this.openPage(pageId);
    if (!page) return { kind: 'expired' };

    const result = matchToken(this.entries, token.trim());
    if (!('entry' in result)) {
      this.onEvent(`sign-in: a token entered on the sign-in page was refused (${result.refusal})`);
      return { kind: 'wrong-token', returnsTo: returnLabel(page.returnAddress) };
    }

    this.sweep();
    const code = randomBytes(32).toString('base64url');
    this.codes.set(hashOf(code), {
      clientId: page.clientId,
      returnAddress: page.returnAddress,
      codeChallenge: page.codeChallenge,
      entry: result.entry,
      expiresAt: this.now() + CODE_TTL_MS,
      redeeming: false,
    });

    const to = new URL(withIssuer(page.returnAddress, this.issuer));
    to.searchParams.set('code', code);
    if (page.state !== undefined) to.searchParams.set('state', page.state);
    this.onEvent(
      `sign-in: ${result.entry.name} signed in, returning to ${hostOf(page.returnAddress)}`,
    );
    return { kind: 'signed-in', redirectTo: to.href };
  }

  /**
   * The app starts to trade a code in: hand over the challenge it must answer.
   *
   * This can be done once per code. The answer is checked by the caller, and a
   * wrong answer must not leave the code usable for a second try, so a second
   * start for the same code is refused and the code is dropped.
   */
  challengeFor(clientId: string, code: string): string {
    const key = hashOf(code);
    const issued = this.codes.get(key);
    if (
      !issued ||
      issued.redeeming ||
      issued.clientId !== clientId ||
      issued.expiresAt <= this.now()
    ) {
      this.codes.delete(key);
      throw new InvalidGrantError('This code is not valid. Start the sign-in again.');
    }
    issued.redeeming = true;
    return issued.codeChallenge;
  }

  /** The app answered the challenge: the code is spent and the tokens are issued. */
  async redeem(
    clientId: string,
    code: string,
    returnAddress?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const key = hashOf(code);
    const issued = this.codes.get(key);
    this.codes.delete(key);
    if (
      !issued ||
      !issued.redeeming ||
      issued.clientId !== clientId ||
      issued.expiresAt <= this.now() ||
      (returnAddress !== undefined && returnAddress !== issued.returnAddress)
    ) {
      throw new InvalidGrantError('This code is not valid. Start the sign-in again.');
    }
    if (resource && !sameResource(resource.href, this.resource)) {
      throw new InvalidTargetError(`This Roster issues tokens for ${this.resource} only.`);
    }

    const end = Math.floor(this.now() / 1000) + SIGN_IN_SECONDS;
    const grant = { entry: issued.entry, clientId, end };
    const refreshToken = await this.issue('refresh', grant, end);
    return this.answer(grant, refreshToken);
  }

  /**
   * The app renews its access token.
   *
   * The refresh token is checked in full every time: signed by this Roster,
   * for this app, made with an API token that is still the person's current
   * one, and not past the end of the sign-in. It is returned unchanged, see
   * property 3 at the top of this file.
   */
  async renew(clientId: string, refreshToken: string, resource?: URL): Promise<OAuthTokens> {
    let grant: Grant;
    try {
      grant = await this.read('refresh', refreshToken);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      this.onEvent(`sign-in: refused to renew a sign-in (${err.message})`);
      // `invalid_grant` is what tells the app to send the person to sign in
      // again, instead of retrying a token that will never work.
      throw new InvalidGrantError('This sign-in has ended. Sign in again.');
    }
    if (grant.clientId !== clientId) {
      throw new InvalidGrantError('This sign-in has ended. Sign in again.');
    }
    if (resource && !sameResource(resource.href, this.resource)) {
      throw new InvalidTargetError(`This Roster issues tokens for ${this.resource} only.`);
    }
    return this.answer(grant, refreshToken);
  }

  /** Who an access token belongs to. Refuses with a 401 challenge when it is not valid. */
  async ownerFor(accessToken: string): Promise<string> {
    return (await this.describe(accessToken)).entry.ownerId;
  }

  /** Everything a valid access token says. */
  async describe(accessToken: string): Promise<Grant> {
    try {
      return await this.read('access', accessToken);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      this.onEvent(`sign-in: refused an access token (${err.message})`);
      throw new UnauthenticatedError(err.message, {
        error: 'invalid_token',
        description: 'Sign-in expired or no longer valid',
      });
    }
  }

  private async answer(
    grant: Omit<Grant, 'expiresAt'>,
    refreshToken: string,
  ): Promise<OAuthTokens> {
    const nowSeconds = Math.floor(this.now() / 1000);
    // Never past the end of the sign-in, so the last access token of a sign-in
    // is a short one and not an extra hour.
    const expiresAt = Math.min(nowSeconds + ACCESS_TOKEN_SECONDS, grant.end);
    return {
      access_token: await this.issue('access', grant, expiresAt),
      token_type: 'Bearer',
      expires_in: expiresAt - nowSeconds,
      refresh_token: refreshToken,
    };
  }

  private issue(
    use: TokenUse,
    grant: Omit<Grant, 'expiresAt'>,
    expiresAt: number,
  ): Promise<string> {
    return new SignJWT({
      use,
      cid: grant.clientId,
      end: grant.end,
      tok: fingerprintOf(grant.entry),
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(this.issuer)
      .setAudience(this.resource)
      .setSubject(grant.entry.name)
      .setIssuedAt(Math.floor(this.now() / 1000))
      .setExpirationTime(expiresAt)
      .sign(this.keys[use]);
  }

  private async read(use: TokenUse, token: string): Promise<Grant> {
    let payload;
    try {
      ({ payload } = await jwtVerify(token, this.keys[use], {
        algorithms: ['HS256'],
        issuer: this.issuer,
        audience: this.resource,
        currentDate: new Date(this.now()),
        requiredClaims: ['sub', 'exp', 'use', 'cid', 'end', 'tok'],
      }));
    } catch (err) {
      throw new Refused(
        err instanceof joseErrors.JWTExpired ? 'expired' : 'not issued by this Roster',
      );
    }
    const { sub, exp, cid, end, tok } = payload;
    if (
      payload.use !== use ||
      typeof sub !== 'string' ||
      typeof exp !== 'number' ||
      typeof cid !== 'string' ||
      typeof end !== 'number' ||
      typeof tok !== 'string'
    ) {
      throw new Refused('not issued by this Roster');
    }
    if (end <= Math.floor(this.now() / 1000)) throw new Refused('expired');

    // The check that makes property 2 true: the person must still be listed,
    // with the same API token they signed in with.
    const entry = this.entries.find((candidate) => candidate.name === sub);
    if (!entry || fingerprintOf(entry) !== tok) {
      throw new Refused('the API token it was made with was replaced or removed');
    }
    return { entry, clientId: cid, end, expiresAt: exp };
  }

  /** The request a page's form carries, if this Roster signed it and it has not expired. */
  private async openPage(pageId: string): Promise<OpenPage | undefined> {
    if (pageId.length === 0 || pageId.length > 4096) return undefined;
    let payload;
    try {
      ({ payload } = await jwtVerify(pageId, this.keys.page, {
        algorithms: ['HS256'],
        issuer: this.issuer,
        audience: this.resource,
        currentDate: new Date(this.now()),
        requiredClaims: ['exp', 'use', 'cid', 'ret', 'cc'],
      }));
    } catch {
      return undefined;
    }
    const { use, cid, ret, cc, st } = payload;
    if (
      use !== 'page' ||
      typeof cid !== 'string' ||
      typeof ret !== 'string' ||
      typeof cc !== 'string' ||
      (st !== undefined && typeof st !== 'string')
    ) {
      return undefined;
    }
    return { clientId: cid, returnAddress: ret, codeChallenge: cc, state: st };
  }

  /**
   * Drop codes that have expired. Runs when a code is made. A code exists only
   * after someone entered a valid token, and lasts a minute, so the map stays
   * small without a ceiling.
   */
  private sweep(): void {
    const now = this.now();
    for (const [key, code] of this.codes) if (code.expiresAt <= now) this.codes.delete(key);
  }
}

/**
 * True for the shape of a token issued by `BrowserSignIn`: three dot-separated
 * parts. An API token (`rst_…`) contains no dot, so it can never look like one.
 */
function looksIssuedHere(credential: string): boolean {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(credential);
}

/**
 * Resolves the caller from an API token or from a token issued at sign-in.
 *
 * The SHAPE of the credential picks the check, and each credential gets exactly
 * one check. There is no "try the other one": a refused API token is never
 * re-read as a sign-in token, or the reverse. Both ways end at the same entry
 * of `ROSTER_TOKENS` and so at the same owner, which is why accepting both is
 * not the caller-chooses-the-weaker-path problem that auth-config.ts refuses.
 */
export class SignInOwnerResolver implements OwnerResolver {
  readonly kind: OwnerResolverKind = 'sign-in';

  constructor(
    private readonly tokens: OwnerResolver,
    private readonly signIn: BrowserSignIn,
  ) {}

  async resolve(headers: Record<string, string | undefined>): Promise<string> {
    const credential = bearerTokenFrom(headers);
    if (credential && looksIssuedHere(credential)) return this.signIn.ownerFor(credential);
    return this.tokens.resolve(headers);
  }

  /** Both ways in end at the same token entries, so the token side knows every name. */
  nameFor(ownerId: string): string | undefined {
    return this.tokens.nameFor?.(ownerId);
  }
}

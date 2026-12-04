/**
 * The inner connect flow: browser consent → a stored, aliased account.
 *
 * Kept out of the route handlers so it can be tested without HTTP, and so the
 * two halves stay obviously paired:
 *
 *   start()    owner + alias -> authorize URL   (owner comes from the VERIFIED
 *                                                caller, never from the query)
 *   complete() code + state  -> connected account
 *
 * Everything between the two halves lives in the pending store, keyed by an
 * opaque `state`. Nothing that decides *whose* account this becomes travels
 * through the browser.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import {
  buildAuthorizeUrl,
  createPkce,
  IssuerKeyStore,
  verifyIdToken,
  createState,
  discoverAuthorizationServer,
  discoverProvider,
  exchangeCode,
  OAuthError,
  registerClient,
  type DiscoveredProvider,
  type FetchLike,
  type PendingAuthorizationStore,
  type RegisteredClient,
  type TokenResponse,
} from '@roster/oauth';
import type { OAuthClientStore } from '@roster/db';
import {
  isIdTokenIdentity,
  type ConnectorDefinition,
  type ConnectorRegistry,
  type UpstreamCaller,
  type VerifiedIdTokenClaims,
} from '@roster/connector-sdk';
import type { StaticOAuthClient } from './static-clients.js';
import type { ConnectService } from '@roster/accounts';
import type { Clock } from '@roster/core-domain';
import {
  ConnectTicketStore,
  TICKET_TTL_MS,
  type BrowserStart,
  type ConnectTicketView,
} from './connect-tickets.js';

export interface ConnectFlowDeps {
  registry: ConnectorRegistry;
  clients: OAuthClientStore;
  pending: PendingAuthorizationStore;
  connect: ConnectService;
  upstream: UpstreamCaller;
  clock: Clock;
  /** Public base URL of this gateway, used to build the callback. */
  baseUrl: string;
  /**
   * Credentials for providers Roster cannot register itself with, keyed by
   * connector id. Empty for a deployment that only uses connectors
   * supporting dynamic registration.
   */
  staticClients?: Map<string, StaticOAuthClient>;
  fetchImpl?: FetchLike;
  /** Overridable so tests can expire a connect ticket without waiting. */
  ticketTtlMs?: number;
}

export interface StartResult extends BrowserStart {
  provider: string;
  alias: string;
}

/** Whose Roster a pending connection joins, as a page shows it. */
export interface PendingConnectionView extends ConnectTicketView {
  providerName: string;
}

/**
 * The callback came back to a browser that did not start the flow, or one
 * whose connect cookie is gone. Nothing was exchanged and the state is still
 * live: the person is asked, on a page that names whose Roster this joins,
 * before `complete` runs again with `confirmedByPerson`.
 */
export class BrowserNotBoundError extends OAuthError {
  constructor(readonly view: PendingConnectionView) {
    super('This browser did not start this connection.');
  }
}

/** SHA-256 of the browser nonce, as the pending authorization keeps it. */
function bindingOf(browserNonce: string): string {
  return createHash('sha256').update(browserNonce).digest('hex');
}

function sameBinding(expected: string, browserNonce: string | undefined): boolean {
  if (!browserNonce) return false;
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(bindingOf(browserNonce), 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface CompleteResult {
  /** Whose Roster the account joined, so the page can say so. */
  ownerId: string;
  provider: string;
  alias: string;
  accountEmail: string | null;
  providerAccountId: string;
}

const ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/i;

/** Re-discovery interval. Long enough to be a cache, short enough to self-heal. */
const DISCOVERY_TTL_MS = 60 * 60 * 1000;

/** The rule for an account's name, shared by connecting and renaming. */
export function assertValidAlias(alias: string): void {
  if (!ALIAS_RE.test(alias)) {
    throw new OAuthError(
      `Invalid alias "${alias}". Use letters, digits, hyphen or underscore (max 63).`,
    );
  }
}

/**
 * Refuse a grant that came back NARROWER than it was requested.
 *
 * Google renders one checkbox per Gmail permission, so a user can untick
 * "create drafts" and still complete the connect: the exchange returns 200, a
 * valid access token, and a `scope` missing what was asked for. Stored as-is
 * that is an account which looks healthy, advertises `gmail_create_draft`, and
 * fails at CALL time with an insufficient-scope error from the provider — a
 * connect that succeeds and a product that is broken later, which is the exact
 * failure the Gmail connector's design is arranged against everywhere else.
 *
 * Checked against `def.scopes` — what the connector DECLARED it needs — and
 * nothing else. A connector that declares none inherits discovery's list, which
 * describes what the resource ACCEPTS rather than what it grants; holding a
 * grant to that standard would fail connects that are perfectly fine.
 *
 * An empty `granted` means the provider returned no `scope` field at all, which
 * RFC 6749 §5.1 permits when the grant matches the request. Absent is not the
 * same as denied, so there is nothing to check and this passes.
 */
function assertScopesGranted(def: ConnectorDefinition, granted: string[]): void {
  if (!def.scopes?.length || granted.length === 0) return;
  const have = new Set(granted);
  const missing = def.scopes.filter((s) => !have.has(s));
  if (missing.length) {
    throw new OAuthError(
      `${def.displayName} did not grant every permission Roster asked for ` +
        `(missing: ${missing.join(', ')}). Connect again and accept all of them.`,
    );
  }
}

export class ConnectFlow {
  private readonly fetchImpl: FetchLike;
  /**
   * Discovery is stable per provider, so it is cached — but with a TTL. An
   * entry that is wrong (a bad first fetch, or endpoints the provider has since
   * rotated) would otherwise be believed for the lifetime of the process.
   */
  private readonly discovered = new Map<string, { value: DiscoveredProvider; at: number }>();

  /** Verification keys per issuer, for connectors identified by ID token. */
  private readonly keyStores = new Map<string, IssuerKeyStore>();

  private readonly tickets: ConnectTicketStore;
  private readonly ticketTtlMs: number;

  constructor(private readonly deps: ConnectFlowDeps) {
    this.fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
    this.ticketTtlMs = deps.ticketTtlMs ?? TICKET_TTL_MS;
    this.tickets = new ConnectTicketStore(deps.clock, this.ticketTtlMs);
  }

  redirectUriFor(provider: string): string {
    return `${this.deps.baseUrl.replace(/\/$/, '')}/connect/${provider}/callback`;
  }

  /**
   * Where to revoke this provider's tokens, and as which client.
   *
   * Lives here because this class already knows both halves: it performs the
   * discovery that yields `revocation_endpoint`, and it holds the dynamic client
   * registration whose `client_id` the revocation must carry. Deriving either
   * one somewhere else would mean a second copy of the redirect-URI convention,
   * free to drift from the one that actually registered the client.
   *
   * Returns null when the provider publishes no revocation endpoint, letting the
   * caller say so rather than post hopefully at a guessed URL — which is exactly
   * how the first implementation came to send every request to a server that had
   * never issued the token.
   */
  async revocationTargetFor(
    provider: string,
  ): Promise<{ url: string; clientId?: string; clientSecret?: string } | null> {
    const def = this.deps.registry.get(provider);
    const discovered = await this.discover(def);
    const url = discovered.metadata.revocation_endpoint;
    if (!url) return null;
    // Same lookup as refresh, and for the same reason. This had the identical
    // latent bug: without `client_id` Linear answers 200 and leaves the token
    // WORKING (see revoke.ts), so on a deployed server this would have reported
    // a successful revocation that never happened — the worst possible failure
    // for the one operation whose entire job is destroying access.
    const client = await this.clientForTokenOps(def, discovered);
    // The secret travels too when there is one. RFC 7009 §2.1 has a
    // CONFIDENTIAL client authenticate when revoking, and a provider that
    // expects credentials and receives none is entitled to refuse — or worse,
    // to accept and do nothing, which is how the client_id omission behaved.
    return { url, clientId: client?.clientId, clientSecret: client?.clientSecret };
  }

  /**
   * Where to refresh this provider's tokens, and as which client.
   *
   * Same reasoning as `revocationTargetFor`, and the same two halves: discovery
   * supplies `token_endpoint`, the stored registration supplies the `client_id`.
   * Getting the endpoint from discovery is not a stylistic choice — Linear's
   * documented `api.linear.app/oauth/token` belongs to a DIFFERENT authorization
   * server than the one that issued these tokens (`mcp.linear.app`), so a
   * hardcoded refresh URL would have failed exactly the way the hardcoded
   * revocation URL did, and looked exactly like an expired token.
   *
   * Uses `find` rather than `clientFor`: registering a new client here would
   * hand back a `client_id` that never issued the refresh token being spent, so
   * the exchange would fail with a confusing `invalid_client`. Null means "no
   * registration for this provider", which is a configuration fact worth
   * reporting, not something to paper over by creating one.
   */
  async refreshTargetFor(
    provider: string,
  ): Promise<{ provider: DiscoveredProvider; client: RegisteredClient } | null> {
    const def = this.deps.registry.get(provider);
    const discovered = await this.discover(def);
    const existing = await this.clientForTokenOps(def, discovered);
    if (!existing) return null;
    return {
      provider: discovered,
      client: {
        clientId: existing.clientId,
        // Without this a confidential provider answers `invalid_client` on
        // every refresh, and the classifier reads that as terminal — so a
        // healthy Gmail account would be marked needs_reauth. Exactly
        // how live accounts once died overnight, from a different direction.
        clientSecret: existing.clientSecret,
        redirectUri: existing.redirectUri,
      },
    };
  }

  /**
   * The registered client to authenticate a REFRESH or REVOCATION as.
   *
   * Not `find(provider, redirectUriFor(...))`, which is what authorization
   * needs. Neither of these grants carries a redirect URI — RFC 6749 §6 sends
   * `grant_type`/`refresh_token`/`scope`, RFC 7009 sends the token and
   * `client_id` — so matching on this server's callback asks a question the
   * protocol never asks, and answers "no client" whenever the token was issued
   * by an instance with a different public URL.
   *
   * Which is not hypothetical: Roster's first production accounts were connected
   * from a local gateway sharing the deployed database, leaving the only
   * registration pointed at `127.0.0.1:3333`. The deployed server then failed
   * every refresh with `invalid_client` and marked healthy accounts
   * `needs_reauth`.
   *
   * Prefers this server's own registration when one exists, so a multi-client
   * deployment still authenticates as itself, and falls back to any registration
   * at the same issuer.
   */
  private async clientForTokenOps(
    def: ConnectorDefinition,
    discovered: DiscoveredProvider,
  ): Promise<RegisteredClient | undefined> {
    // A static client is the only client this provider has, so there is no
    // registration to look up and no ambiguity to resolve.
    const staticClient = this.staticClientFor(def);
    if (staticClient) return staticClient;

    const stored =
      (await this.deps.clients.find(def.id, this.redirectUriFor(def.id))) ??
      (await this.deps.clients.findForIssuer(def.id, discovered.metadata.issuer));
    if (!stored) return undefined;

    // Narrowed to the same shape the static path returns, and deliberately
    // WITHOUT a secret: a dynamically-registered client is public by
    // construction (`clientFor` refuses one that arrives with a secret), so
    // `enc_client_secret` is null on every row this path can reach. Decrypting
    // it here would be dead code implying a capability that does not exist.
    return { clientId: stored.clientId, redirectUri: stored.redirectUri };
  }

  /**
   * Begin a connect on behalf of an AUTHENTICATED caller, returning a
   * first-party URL for that caller's browser.
   *
   * This is the entry point the `roster_connect_account` tool uses, and the
   * split between it and `start()` is the whole point. The owner is known here
   * — the MCP request carried a verified bearer token — but it will NOT be
   * known when the browser arrives, because a navigation cannot send an
   * `Authorization` header. So everything owner-bound happens now: `state` is
   * minted and recorded against this owner, and the resulting authorize URL is
   * held server-side under a single-use ticket.
   *
   * What the caller gets back is deliberately NOT the provider's authorize URL.
   * That URL carries `state`, the only thing binding the eventual callback to an
   * owner; putting it in a tool result would let whoever reads the transcript
   * approve with THEIR provider account and have it stored here. See
   * connect-tickets.ts for what the ticket does and does not protect.
   */
  async startForBrowser(args: {
    ownerId: string;
    provider: string;
    alias: string;
  }): Promise<{ connectUrl: string; provider: string; alias: string; expiresInSec: number }> {
    const started = await this.start(args);
    const ticket = this.tickets.mint({ ...started, ownerId: args.ownerId });
    const base = this.deps.baseUrl.replace(/\/$/, '');
    return {
      connectUrl: `${base}/connect?t=${encodeURIComponent(ticket)}`,
      provider: started.provider,
      alias: started.alias,
      expiresInSec: Math.floor(this.ticketTtlMs / 1000),
    };
  }

  /**
   * What the confirm page shows for a ticket, without using it up. The
   * provider is given by its display name, which is what a person recognises.
   */
  previewTicket(ticket: string): PendingConnectionView | undefined {
    const view = this.tickets.peek(ticket);
    if (!view) return undefined;
    return { ...view, providerName: this.deps.registry.get(view.provider).displayName };
  }

  /** Redeem a browser's ticket for the authorize URL, and the cookie to carry there. */
  redeemTicket(ticket: string): BrowserStart | undefined {
    return this.tickets.redeem(ticket);
  }

  /** Origin of the public base URL: the only site the confirm page's form may post from. */
  get publicOrigin(): string {
    return new URL(this.deps.baseUrl).origin;
  }

  /** How long a started connection can be finished, so its cookie lasts as long. */
  get pendingTtlMs(): number {
    return this.deps.pending.ttlMs;
  }

  async start(args: { ownerId: string; provider: string; alias: string }): Promise<StartResult> {
    const { ownerId, provider, alias } = args;
    assertValidAlias(alias);
    const def = this.deps.registry.get(provider); // throws on unknown provider
    const discovered = await this.discover(def);
    const client = await this.clientFor(def, discovered);

    const pkce = createPkce();
    const state = createState();
    // Goes to the starting browser as a cookie; only its digest is kept here.
    const browserNonce = createState();
    // Minted only for connectors that will actually verify it. `createState`
    // is the same CSPRNG source, so the nonce is as unguessable as the state.
    const nonce = def.identity && isIdTokenIdentity(def.identity) ? createState() : undefined;
    this.deps.pending.put({
      state,
      codeVerifier: pkce.codeVerifier,
      ownerId,
      provider,
      alias,
      redirectUri: client.redirectUri,
      nonce,
      browserBinding: bindingOf(browserNonce),
      createdAt: this.deps.clock.now(),
    });

    return {
      authorizeUrl: buildAuthorizeUrl({
        provider: discovered,
        client,
        pkce,
        state,
        nonce,
        // The connector's list wins when it declares one. Discovery advertises
        // what the resource ACCEPTS, which for Gmail includes full mailbox
        // access — not a sane default to ask every user for.
        scopes: def.scopes,
        extraParams: def.authorizeParams,
      }),
      provider,
      alias,
      state,
      browserNonce,
    };
  }

  /**
   * Finish a connection: exchange the code and store the account.
   *
   * A live `state` says which owner and name this is for, but anyone holding
   * the consent link can produce one: the person who started the flow could
   * send the link to someone else, whose approval would then store THEIR
   * account under the sender. So the callback must also come from the browser
   * that started the flow (its connect cookie, `browserNonce`), or the person
   * must have confirmed on a page that names whose Roster this joins
   * (`confirmedByPerson`). Otherwise this throws BrowserNotBoundError and
   * leaves the state live for that page.
   */
  async complete(args: {
    code: string;
    state: string;
    browserNonce?: string;
    confirmedByPerson?: boolean;
  }): Promise<CompleteResult> {
    const live = this.deps.pending.peek(args.state);
    if (!live) {
      throw new OAuthError('Unknown, expired, or already-used authorization state.');
    }
    if (!args.confirmedByPerson && !sameBinding(live.browserBinding, args.browserNonce)) {
      throw new BrowserNotBoundError({
        ownerId: live.ownerId,
        provider: live.provider,
        alias: live.alias,
        providerName: this.deps.registry.get(live.provider).displayName,
      });
    }
    // Consuming the state is what makes it single-use: a replayed callback,
    // or a second confirmation, finds nothing.
    const pending = this.deps.pending.take(args.state);
    if (!pending) {
      throw new OAuthError('Unknown, expired, or already-used authorization state.');
    }

    const def = this.deps.registry.get(pending.provider);
    const discovered = await this.discover(def);
    const client = await this.clientFor(def, discovered);

    // RFC 6749 §4.1.3: the token request must present the SAME redirect_uri the
    // authorization request used. Recomputing it from current config would
    // silently diverge if baseUrl changed between the two halves, so the value
    // recorded at start() is authoritative and a mismatch is refused outright.
    if (client.redirectUri !== pending.redirectUri) {
      throw new OAuthError(
        'Redirect URI changed while this authorization was in flight. Start again.',
      );
    }

    const tokens = await exchangeCode(this.fetchImpl, {
      provider: discovered,
      client: { ...client, redirectUri: pending.redirectUri },
      code: args.code,
      codeVerifier: pending.codeVerifier,
      now: this.deps.clock.now(),
    });

    // Before resolveIdentity, which for a tool-identity connector spends an
    // upstream round trip that an incomplete grant has already wasted.
    assertScopesGranted(def, tokens.scopes);

    const identity = await this.resolveIdentity(def, discovered, tokens, client, pending.nonce);

    await this.deps.connect.connect({
      ownerId: pending.ownerId,
      provider: pending.provider,
      alias: pending.alias,
      token: {
        providerAccountId: identity.providerAccountId,
        accountEmail: identity.accountEmail,
        scopes: tokens.scopes,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        accessExpiresAt: tokens.accessExpiresAt,
      },
    });

    return {
      ownerId: pending.ownerId,
      provider: pending.provider,
      alias: pending.alias,
      accountEmail: identity.accountEmail,
      providerAccountId: identity.providerAccountId,
    };
  }

  private async discover(def: ConnectorDefinition): Promise<DiscoveredProvider> {
    const cached = this.discovered.get(def.id);
    if (cached && this.deps.clock.now() - cached.at < DISCOVERY_TTL_MS) return cached.value;
    const found =
      def.upstream.kind === 'adapter'
        ? await discoverAuthorizationServer(this.fetchImpl, def.upstream.issuer)
        : await discoverProvider(this.fetchImpl, def.upstream.url);
    this.discovered.set(def.id, { value: found, at: this.deps.clock.now() });
    return found;
  }

  /**
   * The hand-registered client for this provider, or null when it registers
   * dynamically.
   *
   * Keyed off the connector's DECLARATION, not off whether credentials happen to
   * be configured — a stray environment variable must not be able to change how
   * a connector authenticates, and a missing one for a static connector is
   * already a startup failure rather than something to discover here.
   */
  private staticClientFor(def: ConnectorDefinition): RegisteredClient | null {
    if (def.clientRegistration !== 'static') return null;
    const configured = this.deps.staticClients?.get(def.id);
    if (!configured) {
      throw new OAuthError(
        `Connector "${def.id}" needs a statically-configured OAuth client and none is ` +
          `available. This should have failed at startup; see static-clients.ts.`,
      );
    }
    return {
      clientId: configured.clientId,
      clientSecret: configured.clientSecret,
      redirectUri: this.redirectUriFor(def.id),
    };
  }

  /** Reuse the stored registration, or register once and persist it. */
  private async clientFor(
    def: ConnectorDefinition,
    discovered: DiscoveredProvider,
  ): Promise<RegisteredClient> {
    // Static first: there is nothing to register, nothing to persist, and the
    // redirect URI still has to match what was entered by hand in the
    // provider's dashboard.
    const staticClient = this.staticClientFor(def);
    if (staticClient) return staticClient;

    const redirectUri = this.redirectUriFor(def.id);
    const existing = await this.deps.clients.find(def.id, redirectUri);
    if (existing) return { clientId: existing.clientId, redirectUri };

    const registered = await registerClient(this.fetchImpl, discovered, {
      clientName: 'Roster',
      redirectUri,
      scopes: discovered.scopesSupported,
    });

    // We ask for a public client. If a provider issues a secret anyway, refuse
    // loudly: storing it would mean plaintext at rest (the vault is not wired in
    // here), and dropping it silently would make every later token exchange fail
    // with an opaque provider error. Neither is acceptable, so say so instead.
    if (registered.clientSecret) {
      throw new OAuthError(
        `Provider "${def.id}" issued a confidential client (client_secret). Roster ` +
          `only supports public clients with PKCE today — encrypted client-secret ` +
          `storage is not implemented.`,
      );
    }

    // save() returns the winner: a concurrent boot may have registered first,
    // and that is the client the provider actually knows about.
    const stored = await this.deps.clients.save({
      provider: def.id,
      issuer: discovered.metadata.issuer,
      clientId: registered.clientId,
      // Public clients are the norm. A secret would need envelope encryption
      // before it could be stored, which no provider has required yet.
      encClientSecret: null,
      kmsKeyVersion: null,
      redirectUri,
      scopes: discovered.scopesSupported,
    });
    return { clientId: stored.clientId, redirectUri };
  }

  /**
   * Ask the provider who this token belongs to, using the connector's declared
   * identity spec. Without it there is nothing to key an account on but a hash
   * of the token, which is a dev placeholder, not an identity.
   */
  private async resolveIdentity(
    def: ConnectorDefinition,
    discovered: DiscoveredProvider,
    tokens: TokenResponse,
    client: RegisteredClient,
    nonce: string | undefined,
  ) {
    if (!def.identity) {
      throw new OAuthError(
        `Connector "${def.id}" declares no identity spec, so the connected account cannot be identified.`,
      );
    }

    if (isIdTokenIdentity(def.identity)) {
      return def.identity.extract(
        await this.verifiedClaims(def, discovered, tokens, client, nonce),
      );
    }

    const res = await this.deps.upstream.call({
      connectorId: def.id,
      tool: def.identity.tool,
      args: def.identity.args ?? {},
      upstream: def.upstream,
      accessToken: tokens.accessToken,
    });
    if (res.isError) {
      throw new OAuthError(`Identity lookup failed for "${def.id}".`);
    }
    return def.identity.extract(unwrapToolContent(res.content));
  }

  /**
   * Verify the ID token that arrived with the grant, and hand back its claims.
   *
   * The signature is checked against the issuer's PUBLISHED keys even though the
   * token came straight from the token endpoint over TLS. Google says that check
   * is optional in exactly this situation, and it is done anyway: the claim
   * being read (`sub`) becomes the primary key binding an alias to a provider
   * account, so a wrong value silently attaches the wrong mailbox and nothing
   * downstream would notice. "Trust the transport" is also a property of today's
   * call path rather than of the type — a later refactor accepting an ID token
   * from elsewhere would inherit the assumption without the reasoning.
   */
  private async verifiedClaims(
    def: ConnectorDefinition,
    discovered: DiscoveredProvider,
    tokens: TokenResponse,
    client: RegisteredClient,
    nonce: string | undefined,
  ): Promise<VerifiedIdTokenClaims> {
    if (!tokens.idToken) {
      throw new OAuthError(
        `Connector "${def.id}" identifies accounts from an ID token, but the provider ` +
          `returned none. The "openid" scope is required for one to be issued.`,
      );
    }
    const jwksUri = discovered.metadata.jwks_uri;
    if (!jwksUri) {
      // Without published keys there is nothing to verify against, and accepting
      // the token unverified would defeat the point of asking for it.
      throw new OAuthError(
        `Provider "${def.id}" publishes no jwks_uri, so its ID token cannot be verified.`,
      );
    }

    if (nonce === undefined) {
      // `start` mints one for every id-token connector and the pending store is
      // in-process, so today this cannot happen. It is checked because the thing
      // making it unreachable is an implementation detail due to change: once
      // pending authorizations move to a shared store, a record that
      // round-trips without its nonce would silently downgrade `verifyIdToken`
      // to skipping the replay check rather than failing.
      throw new OAuthError(
        `Connector "${def.id}" identifies accounts from an ID token, but the pending ` +
          `authorization carries no nonce to bind it to this request.`,
      );
    }

    const verified = await verifyIdToken(tokens.idToken, this.keysFor(discovered.metadata.issuer), {
      // From DISCOVERY, never from the token — reading the issuer out of the
      // token being checked would make the check circular.
      issuer: discovered.metadata.issuer,
      // What binds the token to Roster: an ID token minted for another client at
      // the same issuer is correctly signed and about a real user, just not ours.
      audience: client.clientId,
      nonce,
    });

    return {
      subject: verified.subject,
      email: verified.email,
      emailVerified: verified.emailVerified,
      name: verified.name,
      claims: verified.claims as Record<string, unknown>,
    };
  }

  /**
   * One key store per issuer, so JWKS is fetched once and rotation, unknown-kid
   * cooldown and negative caching all come for free.
   *
   * The store resolves `jwks_uri` from the issuer's own RFC 8414 document rather
   * than being handed one, which re-checks that the document self-identifies as
   * this issuer — so a host answering on the issuer's behalf cannot redirect key
   * discovery somewhere else.
   */
  private keysFor(issuer: string) {
    let store = this.keyStores.get(issuer);
    if (!store) {
      store = new IssuerKeyStore({ issuer, fetchImpl: this.fetchImpl });
      this.keyStores.set(issuer, store);
    }
    return store.getKey;
  }
}

/**
 * MCP tool results arrive as content blocks whose text is usually JSON. Unwrap
 * one layer so connector extractors work on the object, not on transport
 * packaging they should not have to know about.
 */
export function unwrapToolContent(content: unknown): unknown {
  const first = Array.isArray(content) ? content[0] : content;
  const text = (first as { text?: unknown } | undefined)?.text;
  if (typeof text !== 'string') return content;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

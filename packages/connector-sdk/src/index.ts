/**
 * Connector SDK — the plug-and-play contract. Adding an app = one connector
 * module that implements ConnectorDefinition + its own contract tests. Nothing
 * else in the codebase changes.
 *
 * `upstream` says how Roster reaches the provider:
 *  - 'http'    : the provider's remote MCP server, with the account's token
 *                injected as a bearer header. Preferred: the provider owns the
 *                tools, and Roster only forwards.
 *  - 'adapter' : the provider's own API, through a thin adapter that ships in
 *                the connector. For a provider whose MCP server is not open to
 *                everyone: Google's Gmail MCP needs each Cloud project enrolled
 *                in a preview program, so a self-hosted Roster could not rely
 *                on it.
 */

import type { UpstreamCaller } from './upstream';

export type TokenLongevity = 'non_expiring' | 'refresh' | 'rotating' | 'sliding';

/**
 * How Roster obtains the OAuth client it authenticates AS for this provider.
 *
 * - 'dynamic' : Roster registers itself at runtime (RFC 7591) and gets a public
 *               client it can use with PKCE alone. Linear, Notion and Atlassian
 *               all work this way, and it is why Roster ships no credentials.
 * - 'static'  : the client was created by hand in the provider's dashboard and
 *               its id/secret arrive from configuration. Google
 *               publishes no `registration_endpoint` at all and offers no
 *               `token_endpoint_auth_method` of `none`, so there is no version
 *               of this Roster can do for itself.
 *
 * Declared rather than inferred from discovery, deliberately. Falling back to
 * static the moment a `registration_endpoint` goes missing would turn a
 * provider outage — or a provider quietly dropping dynamic registration — into
 * a silent switch to credentials that may not be configured, surfacing as a
 * confusing `invalid_client` on somebody's connect. A connector that expects to
 * self-register should fail loudly when it cannot.
 */
export type ClientRegistrationMode = 'dynamic' | 'static';

export interface ConnectorToolSpec {
  /** Roster-facing name, e.g. "linear_list_issues". */
  name: string;
  description: string;
  /** JSON Schema for inputs (excluding the injected `account` alias). */
  inputSchema: Record<string, unknown>;
  /**
   * Upstream tool name to forward to, when it differs from the Roster-facing
   * `name`. Defaults to `name`. Curated forwarding often renames upstream tools
   * (e.g. upstream `list_issues` → Roster `linear_list_issues`).
   */
  upstreamName?: string;
  /**
   * Builds the upstream tool's arguments from the Roster-facing ones, when the
   * two differ in shape and not only in name. Defaults to forwarding them as
   * they are.
   *
   * For an upstream whose one tool does too much to approve safely. Cloudflare
   * offers a single `execute` that runs a script, and a script can both read
   * and delete. A person cannot approve a script they only see the first line
   * of, so the connector offers narrow tools (a GET; a change with its method
   * and path) and builds the script from their arguments here. The approval
   * prompt shows the Roster-facing arguments, which is the point.
   *
   * It runs before the approval prompt, so it is also where arguments are
   * checked: throw to refuse the call, with a message the model can act on.
   * It must be pure: no network, no credentials, and the same answer for the
   * same arguments.
   */
  upstreamArgs?: (args: Record<string, unknown>) => Record<string, unknown>;
  /**
   * Whether the tool changes anything. True drives the human-in-the-loop
   * confirmation the gateway enforces, and a read-only account's refusal;
   * the forwarder never trusts the client to gate these.
   *
   * Required, so that leaving it out is a compile error rather than a read:
   * a tool added or renamed without a decision must not quietly run without
   * approval, on read-only accounts too. Where the provider labels its own
   * tools, a test checks every `false` against its `readOnlyHint`.
   */
  mutates: boolean;
  /**
   * For a write: true when it can delete or overwrite something that already
   * exists, false when it only adds. Every write declares it (a test checks),
   * and it becomes the tool's MCP `destructiveHint`. Left out, a write is
   * described as destructive.
   *
   * A hint for clients and directories only. Roster's own approval prompt and
   * read-only accounts are driven by `mutates`, never by this.
   */
  destructive?: boolean;
}

export type UpstreamSpec =
  | { kind: 'http'; url: string }
  | {
      kind: 'adapter';
      /**
       * The OAuth authorization server, named here because an API has no
       * protected-resource document to discover it from. Its RFC 8414 or OIDC
       * metadata supplies the endpoints, as discovery does for an MCP server.
       */
      issuer: string;
      /** Performs a tool call against the provider's API. */
      adapter: UpstreamCaller;
    };

/** Who a freshly connected token belongs to. */
export interface ProviderIdentity {
  /** Stable per-account id. Binds the alias and detects duplicates. */
  providerAccountId: string;
  accountEmail: string | null;
  /** Optional human label, e.g. the workspace an account sits in. */
  label?: string;
}

/**
 * How to answer "which account did we just connect?" — the one hook a connector
 * cannot inherit, because only the provider knows.
 *
 * Declared as a tool call plus a pure extractor rather than free-form code, so
 * it is testable with no network and never touches credentials: the gateway
 * makes the call with the freshly issued token and passes only the result here.
 *
 * Choose the identity field carefully. Two Linear accounts belonging to the SAME
 * person in different organisations share an email address but have distinct
 * user ids — keying on email would collapse them and reject the second as a
 * duplicate. Verified against two live accounts.
 */
export interface ToolIdentitySpec {
  /** Default. Present so the union discriminates without breaking older specs. */
  from?: 'tool';
  /** Upstream tool to call, e.g. "get_user". */
  tool: string;
  args?: Record<string, unknown>;
  extract: (result: unknown) => ProviderIdentity;
}

/**
 * The verified claims of an OIDC ID token, as a connector sees them.
 *
 * Structural rather than imported, so the SDK keeps no dependency on the OAuth
 * package. Verification — signature against the issuer's published keys,
 * audience bound to our client, issuer, expiry, nonce — happens before a
 * connector's `extract` is ever called, so everything here has been checked.
 */
export interface VerifiedIdTokenClaims {
  /** `sub`. Stable and never reused — the only safe account key. */
  subject: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  claims: Record<string, unknown>;
}

/**
 * Identity from the ID token rather than an upstream call.
 *
 * Needed because not every provider exposes a "who am I" tool. Google's Gmail
 * MCP has thirteen tools and not one of them reports the signed-in user, so
 * there is nothing to call — the identity has to come from the token that
 * arrived with the grant.
 */
export interface IdTokenIdentitySpec {
  from: 'id_token';
  extract: (claims: VerifiedIdTokenClaims) => ProviderIdentity;
}

export type IdentitySpec = ToolIdentitySpec | IdTokenIdentitySpec;

/** Narrow an identity spec to the ID-token variant. */
export function isIdTokenIdentity(spec: IdentitySpec): spec is IdTokenIdentitySpec {
  return spec.from === 'id_token';
}

/**
 * STATIC fallback revocation endpoint, for providers that do not publish
 * RFC 8414 metadata.
 *
 * Prefer discovery. The authorization server that issued a token is the only
 * one that can revoke it, and for anything reached through an MCP server that
 * is often NOT the provider's headline OAuth app — Linear's MCP issuer is
 * `https://mcp.linear.app`, whose revocation endpoint bears no resemblance to
 * the `api.linear.app/oauth/revoke` in Linear's public docs. Hardcoding the
 * documented URL there produced 401s that looked like a token problem.
 *
 * So this exists for classic fixed-endpoint providers (Google's
 * `oauth2.googleapis.com/revoke`, say) that never go through dynamic
 * registration. When discovery yields a `revocation_endpoint`, it wins.
 *
 * A connector that genuinely cannot revoke should declare nothing, so disconnect
 * can say so plainly rather than imply a guarantee it never obtained.
 */
export interface RevokeSpec {
  /** RFC 7009 revocation endpoint. */
  url: string;
  /**
   * Extra form fields the provider requires. Never put a client secret here:
   * connector definitions are static, non-secret code.
   */
  extraFields?: Record<string, string>;
}

export interface ConnectorDefinition {
  id: string;
  displayName: string;
  /**
   * Inner-OAuth provider whose token this connector needs (if any). Descriptive
   * only: nothing in Roster reads it today.
   */
  authProviderId?: string;
  upstream: UpstreamSpec;
  /** How to revoke this provider's tokens on disconnect. */
  revoke?: RevokeSpec;
  /**
   * Declared token behaviour, checked against a live grant when the connector
   * is written (scripts/verify-token-longevity.mjs). Descriptive: the refresher
   * works from the expiry each grant actually returns, not from this.
   */
  tokenLongevity: TokenLongevity;
  /**
   * How Roster gets its OAuth client here. Defaults to 'dynamic', which is the
   * only mode that needs no configuration and therefore the only safe default:
   * a connector that forgot to declare 'static' fails at startup with a missing
   * credential, rather than shipping and attempting an unauthenticated exchange.
   */
  clientRegistration?: ClientRegistrationMode;
  /**
   * Scopes to request, overriding the ones discovery advertises.
   *
   * Discovery's list is what the resource ACCEPTS, not what Roster should ask
   * for, and Gmail is where the difference stops being academic. Its
   * protected-resource document advertises five scopes, one of which is
   * `https://mail.google.com/` — full mailbox access including permanent
   * delete. Requesting the advertised set would ask every user for the most
   * dangerous grant Google offers in order to read a thread.
   *
   * It is also the only way to request a scope the RESOURCE does not list.
   * `openid` and `email` belong to the authorization server rather than the
   * Gmail resource, so they appear in no `scopes_supported` anywhere — and
   * without `openid` no ID token is issued, which is precisely how an
   * id_token-identified connector learns whose account it just connected.
   *
   * Omit for a connector where the advertised set is already right; Linear's
   * `read`/`write` pair is exactly what Roster wants.
   */
  scopes?: string[];
  /**
   * Extra authorization-request parameters this provider requires.
   *
   * Deliberately a plain map rather than named fields: these are provider
   * dialect, not protocol. Google needs `access_type=offline` before it will
   * issue a refresh token at all — the default is `online`, and Roster would
   * hold an account that dies one hour after connecting with no way to renew
   * it. That is how live accounts once died overnight, here from a provider
   * that documents the behaviour plainly.
   *
   * The connect flow refuses any key that would collide with a parameter the
   * protocol owns (`state`, `code_challenge`, `scope` and friends), so this
   * cannot be used to weaken the flow itself — see `buildAuthorizeUrl`.
   */
  authorizeParams?: Record<string, string>;
  /**
   * Resolves the connected account's identity after an OAuth exchange.
   * Optional only because the dev seed path derives a placeholder from the
   * token; any connector reachable through the real connect flow needs it.
   */
  identity?: IdentitySpec;
  /**
   * Every token shape this provider issues, so redaction can recognise them.
   *
   * PLURAL deliberately. Linear issues two unrelated formats — `lin_api_…`
   * personal keys and an OAuth token with no prefix at all — and declaring only
   * the first left every OAuth token unredacted while the conformance test
   * passed. One shape per provider is the assumption that caused the bug.
   *
   * Optional in the type only so `defineConnector` and the registry can raise a
   * clearer error than a type mismatch; both refuse a connector without it.
   */
  secretPatterns?: Array<{ name: string; re: RegExp }>;
  /** Curated subset of tools exposed to the model (never the whole upstream). */
  tools: ConnectorToolSpec[];
}

const ID_RE = /^[a-z][a-z0-9_]*$/;

export function defineConnector(def: ConnectorDefinition): ConnectorDefinition {
  if (!ID_RE.test(def.id)) {
    throw new Error(`Invalid connector id "${def.id}" (use lower_snake_case)`);
  }
  if (def.tools.length === 0) {
    throw new Error(`Connector "${def.id}" declares no tools`);
  }
  const names = new Set<string>();
  for (const t of def.tools) {
    if (names.has(t.name)) throw new Error(`Duplicate tool "${t.name}" in connector "${def.id}"`);
    names.add(t.name);
  }
  assertRedactable(def);
  assertClassified(def);
  return def;
}

/** The upstream tool name a Roster-facing tool forwards to (alias-aware). */
export function upstreamToolName(spec: ConnectorToolSpec): string {
  return spec.upstreamName ?? spec.name;
}

/** The arguments a Roster-facing call forwards upstream (see `upstreamArgs`). */
export function upstreamArguments(
  spec: ConnectorToolSpec,
  args: Record<string, unknown>,
): Record<string, unknown> {
  return spec.upstreamArgs ? spec.upstreamArgs(args) : args;
}

/**
 * Refuse a connector whose tokens redaction could not recognise.
 *
 * Enforced at BOTH definition and registration. `defineConnector` alone was
 * bypassable: `ConnectorDefinition` is an exported interface, so a plain object
 * satisfying it could be handed straight to `register()` and skip the check
 * entirely. The registration boundary is the one every connector must cross.
 */
export function assertRedactable(def: ConnectorDefinition): void {
  const patterns = def.secretPatterns;
  if (!patterns || patterns.length === 0) {
    throw new Error(
      `Connector "${def.id}" declares no secretPatterns. Redaction cannot recognise ` +
        `its tokens, so they would pass through logs and error bodies untouched.`,
    );
  }
  for (const p of patterns) {
    if (!p.re.global) {
      throw new Error(`Connector "${def.id}" pattern "${p.name}" must use the g flag`);
    }
    // Sticky anchors matching at lastIndex, so the pattern would only ever fire
    // at offset 0 — passing every check while leaving tokens mid-line in the
    // clear. Refused here as well as at registration.
    if (p.re.sticky) {
      throw new Error(
        `Connector "${def.id}" pattern "${p.name}" must not use the y (sticky) flag: ` +
          `it would only match at the start of a string.`,
      );
    }
  }
}

/**
 * Refuse a connector with a tool that does not say whether it writes.
 *
 * The type requires `mutates`, but nothing that builds the release (esbuild)
 * or runs from source (tsx) checks types, and a cast or a plain object gets
 * past them anyway. A tool that slipped through would run as a read: no
 * approval, and allowed on read-only accounts. Enforced at definition and at
 * registration, like `assertRedactable`, for the same reason.
 */
export function assertClassified(def: ConnectorDefinition): void {
  for (const t of def.tools) {
    if (typeof (t as { mutates?: unknown }).mutates !== 'boolean') {
      throw new Error(
        `Connector "${def.id}" tool "${t.name}" does not say whether it writes. Set ` +
          `mutates: true for anything that changes something, or false for a tool the ` +
          `provider labels read-only.`,
      );
    }
  }
}

export class ConnectorRegistry {
  private readonly byId = new Map<string, ConnectorDefinition>();

  register(def: ConnectorDefinition): void {
    if (this.byId.has(def.id)) {
      throw new Error(`Connector "${def.id}" is already registered`);
    }
    assertRedactable(def);
    assertClassified(def);
    this.byId.set(def.id, def);
  }

  get(id: string): ConnectorDefinition {
    const def = this.byId.get(id);
    if (!def) throw new Error(`Unknown connector "${id}"`);
    return def;
  }

  ids(): string[] {
    return [...this.byId.keys()];
  }

  list(): ConnectorDefinition[] {
    return [...this.byId.values()];
  }
}

export * from './upstream';
export * from './revoke';

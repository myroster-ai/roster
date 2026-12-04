/**
 * OAuth 2.1 types for the inner (per-account) connect flow.
 *
 * Roster does NOT ship pre-registered client credentials per provider. Every
 * field here is discovered from the provider's own metadata at runtime
 * (RFC 9728 + RFC 8414) and the client is created by Dynamic Client
 * Registration (RFC 7591). Verified against Linear's remote MCP, which issues a
 * public client (`token_endpoint_auth_method: "none"`) usable with PKCE alone.
 */

/** RFC 9728 protected-resource metadata, served by the MCP endpoint itself. */
export interface ProtectedResourceMetadata {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
}

/**
 * RFC 8414 authorization-server metadata.
 *
 * `authorization_endpoint` / `token_endpoint` are optional at the TYPE level
 * even though RFC 8414 requires them, because Roster reads this document from
 * two sides. The connect flow needs the endpoints; ID-token verification needs
 * only `jwks_uri` and would rather fail on a missing `jwks_uri` than on a
 * missing endpoint it will never call. `fetchAuthServerMetadata` takes the
 * fields the CALLER requires and enforces those, so neither side silently
 * accepts a document that is useless to it.
 */
export interface AuthServerMetadata {
  issuer: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  registration_endpoint?: string;
  revocation_endpoint?: string;
  /** Where the issuer publishes the public keys its tokens are signed with. */
  jwks_uri?: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
}

/** `T` with the keys in `K` made non-optional. */
export type WithRequired<T, K extends keyof T> = T & { [P in K]-?: T[P] };

/** What discovery resolves to for one provider. */
export interface DiscoveredProvider {
  /**
   * RFC 8707 resource indicator: the audience tokens are bound to.
   *
   * Absent for a provider reached through its own API rather than an MCP
   * server (`discoverAuthorizationServer`). There is no MCP resource to bind
   * the token to, and the provider's API names none, so nothing is sent.
   */
  resource?: string;
  /**
   * Endpoints are non-optional here even though they are optional on
   * `AuthServerMetadata`: discovery refuses any document missing them, so by the
   * time a provider is "discovered" both are known to be present.
   */
  metadata: WithRequired<AuthServerMetadata, 'authorization_endpoint' | 'token_endpoint'>;
  scopesSupported: string[];
}

/** A client Roster registered for itself against one provider. */
export interface RegisteredClient {
  clientId: string;
  /** Present only if the server issued a confidential client. */
  clientSecret?: string;
  redirectUri: string;
}

/** One in-flight authorization, held between /connect and /connect/callback. */
export interface PendingAuthorization {
  state: string;
  codeVerifier: string;
  ownerId: string;
  provider: string;
  alias: string;
  redirectUri: string;
  /**
   * OIDC nonce, when the provider may return an ID token.
   *
   * Binds that token to THIS authorization request, so one captured from an
   * earlier exchange cannot be substituted. Held server-side alongside the PKCE
   * verifier — the browser never carries it back.
   */
  nonce?: string;
  /**
   * SHA-256 (hex) of a one-time nonce held by the browser that started this flow, in
   * a cookie. The callback must present it, so a consent link forwarded to
   * someone else cannot attach THEIR account to this owner without them being
   * told whose it becomes. Only the digest is kept here.
   */
  browserBinding: string;
  createdAt: number;
}

/** Normalised token response. Times are epoch ms; null means non-expiring. */
export interface TokenResponse {
  accessToken: string;
  refreshToken: string | null;
  accessExpiresAt: number | null;
  scopes: string[];
  /** Raw id_token when the provider issued one (identity, not credentials). */
  idToken?: string;
}

export class OAuthError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /**
     * The provider's own `error` code (RFC 6749 §5.2), such as `invalid_grant`.
     * What a failure means is decided on this, never on the message: the message
     * carries the provider's free-text description, which can say anything.
     */
    readonly code?: string,
  ) {
    super(message);
    this.name = 'OAuthError';
  }
}

/** Injected so tests never touch the network. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

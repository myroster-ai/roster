/**
 * Registration, authorize-URL construction, and code/refresh exchange.
 *
 * Roster registers ITSELF once per provider (RFC 7591) rather than shipping
 * credentials, then drives a standard authorization-code + PKCE flow carrying
 * the RFC 8707 `resource` indicator so the issued token is audience-bound to
 * the MCP endpoint it will be injected into.
 */

import {
  OAuthError,
  type DiscoveredProvider,
  type FetchLike,
  type RegisteredClient,
  type TokenResponse,
} from './types';
import { FETCH_TIMEOUT_MS } from './discovery';
import type { Pkce } from './pkce';

/** Register Roster as a client with one provider. Do this once, then persist. */
export async function registerClient(
  fetchImpl: FetchLike,
  provider: DiscoveredProvider,
  opts: { clientName: string; redirectUri: string; scopes?: string[] },
): Promise<RegisteredClient> {
  const endpoint = provider.metadata.registration_endpoint;
  if (!endpoint) {
    throw new OAuthError(
      `Provider "${provider.metadata.issuer}" does not advertise a registration ` +
        `endpoint, so a client must be registered by hand (Google is the notable case).`,
    );
  }

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    // Not followed: a 307 or 308 would re-send this body to an address that
    // passed none of the checks the endpoint itself did.
    redirect: 'manual',
    body: JSON.stringify({
      client_name: opts.clientName,
      redirect_uris: [opts.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: (opts.scopes ?? provider.scopesSupported).join(' '),
    }),
  });

  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof body.client_id !== 'string') {
    throw new OAuthError(
      `Client registration failed: ${JSON.stringify(body).slice(0, 200)}`,
      res.status,
    );
  }

  return {
    clientId: body.client_id,
    clientSecret: typeof body.client_secret === 'string' ? body.client_secret : undefined,
    redirectUri: opts.redirectUri,
  };
}

/**
 * Authorization parameters the PROTOCOL owns, which a connector may not supply.
 *
 * `extraParams` exists for provider dialect (`access_type`, `prompt`), and every
 * name here is something whose value is decided by the flow itself. The reason
 * it is a hard refusal rather than a precedence rule is `state` and
 * `code_challenge`: state is the only thing binding a callback to an owner, and
 * the challenge is the only thing binding the code to this client. A connector
 * definition that overwrote either — by typo as easily as by intent — would
 * produce a flow that still completes successfully while protecting nothing.
 */
const RESERVED_AUTHORIZE_PARAMS = new Set([
  'response_type',
  'client_id',
  'redirect_uri',
  'state',
  'code_challenge',
  'code_challenge_method',
  'resource',
  'scope',
  'nonce',
]);

export function buildAuthorizeUrl(args: {
  provider: DiscoveredProvider;
  client: RegisteredClient;
  pkce: Pkce;
  state: string;
  scopes?: string[];
  nonce?: string;
  /** Provider-specific extras, e.g. Google's `access_type=offline`. */
  extraParams?: Record<string, string>;
}): string {
  const { provider, client, pkce, state } = args;
  const url = new URL(provider.metadata.authorization_endpoint);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    state,
    code_challenge: pkce.codeChallenge,
    code_challenge_method: pkce.codeChallengeMethod,
  });
  // RFC 8707: bind the token to the resource it will be presented to, so a
  // token minted for one provider cannot be replayed against another.
  if (provider.resource) params.set('resource', provider.resource);
  // Only when we intend to check it. Providers that issue no ID token ignore
  // it, but sending one we never verify would be decoration.
  if (args.nonce) params.set('nonce', args.nonce);
  const scopes = args.scopes ?? provider.scopesSupported;
  if (scopes.length) params.set('scope', scopes.join(' '));

  // Applied AFTER the protocol parameters so the reserved check is the only
  // thing standing between a connector and them — and it throws rather than
  // dropping the key, because a silently ignored `state` override is a
  // connector author believing something that is not happening.
  for (const [key, value] of Object.entries(args.extraParams ?? {})) {
    if (RESERVED_AUTHORIZE_PARAMS.has(key)) {
      throw new OAuthError(
        `Authorization parameter "${key}" is owned by the OAuth flow and cannot be ` +
          `set by a connector.`,
      );
    }
    params.set(key, value);
  }

  url.search = params.toString();
  return url.toString();
}

/** Epoch-ms expiry from an `expires_in` seconds value, or null when absent. */
function expiryFrom(body: Record<string, unknown>, now: number): number | null {
  const secs = body.expires_in;
  return typeof secs === 'number' && Number.isFinite(secs) ? now + secs * 1000 : null;
}

/**
 * The granted scopes from a token response, whatever the delimiter.
 *
 * RFC 6749 §3.3 says space-delimited, and Google, Linear and the MCP servers
 * behind them comply. Slack does not: `oauth.v2.user.access` returns
 * `"channels:history,groups:history,…"` with commas. Split on a space alone and
 * that whole list arrives as ONE scope that matches nothing, so the connect
 * flow reports every declared scope as missing — after a consent the user
 * granted in full. Found live on the first production Slack connect
 * (2026-08-25); the comma is tolerated rather than special-cased, since a
 * provider that mixes both would otherwise break the same way.
 */
export function parseScopeList(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  return raw.split(/[\s,]+/).filter((s) => s.length > 0);
}

function normaliseToken(body: Record<string, unknown>, now: number): TokenResponse {
  if (typeof body.access_token !== 'string') {
    // Names only: a 200 without a top-level access_token may still carry tokens
    // elsewhere (Slack nests a user token), and this message reaches a web page.
    throw new OAuthError(
      `Token response carried no access_token (fields: ${Object.keys(body).slice(0, 20).join(', ') || 'none'})`,
    );
  }
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : null,
    accessExpiresAt: expiryFrom(body, now),
    scopes: parseScopeList(body.scope),
    idToken: typeof body.id_token === 'string' ? body.id_token : undefined,
  };
}

/** The `resource` form field, when the provider has a resource to bind to. */
function resourceOf(provider: DiscoveredProvider): { resource?: string } {
  return provider.resource ? { resource: provider.resource } : {};
}

async function postToken(
  fetchImpl: FetchLike,
  provider: DiscoveredProvider,
  client: RegisteredClient,
  params: Record<string, string>,
  now: number,
): Promise<TokenResponse> {
  const form = new URLSearchParams({ ...params, client_id: client.clientId });
  // Public clients have no secret; send one only if the server issued one.
  if (client.clientSecret) form.set('client_secret', client.clientSecret);

  const res = await fetchImpl(provider.metadata.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    // Not followed: a 307 or 308 would re-send the code verifier, the refresh
    // token or the client secret to an address nobody checked.
    redirect: 'manual',
    body: form.toString(),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    // OAuth error bodies are safe to surface (error/error_description); the
    // token itself is never present on a failure.
    throw new OAuthError(
      `Token endpoint returned ${res.status}: ${String(body.error ?? '')} ${String(body.error_description ?? '')}`.trim(),
      res.status,
      typeof body.error === 'string' ? body.error : undefined,
    );
  }
  return normaliseToken(body, now);
}

export async function exchangeCode(
  fetchImpl: FetchLike,
  args: {
    provider: DiscoveredProvider;
    client: RegisteredClient;
    code: string;
    codeVerifier: string;
    now: number;
  },
): Promise<TokenResponse> {
  return postToken(
    fetchImpl,
    args.provider,
    args.client,
    {
      grant_type: 'authorization_code',
      code: args.code,
      redirect_uri: args.client.redirectUri,
      code_verifier: args.codeVerifier,
      ...resourceOf(args.provider),
    },
    args.now,
  );
}

export async function refreshAccessToken(
  fetchImpl: FetchLike,
  args: {
    provider: DiscoveredProvider;
    client: RegisteredClient;
    refreshToken: string;
    now: number;
  },
): Promise<TokenResponse> {
  return postToken(
    fetchImpl,
    args.provider,
    args.client,
    {
      grant_type: 'refresh_token',
      refresh_token: args.refreshToken,
      ...resourceOf(args.provider),
    },
    args.now,
  );
}

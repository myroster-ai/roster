/**
 * Provider discovery — the step that removes the dashboard.
 *
 * Given only the upstream MCP URL, resolve where to send the user and where to
 * exchange the code, by reading the provider's own published metadata:
 *
 *   1. RFC 9728 `/.well-known/oauth-protected-resource` on the resource server
 *      → which authorization server(s) protect it.
 *   2. RFC 8414 `/.well-known/oauth-authorization-server` on that issuer
 *      → authorize / token / registration endpoints.
 *
 * RFC 8414 specifies the well-known segment be inserted between host and path
 * for issuers that have a path component, while plenty of servers only serve it
 * at the root. Both are tried, in spec order, because guessing wrong looks
 * identical to "provider does not support OAuth".
 */

import { BlockList, isIP } from 'node:net';
import {
  OAuthError,
  type AuthServerMetadata,
  type DiscoveredProvider,
  type FetchLike,
  type WithRequired,
} from './types';

/** Outbound calls must not hang: Node's fetch has no default timeout. */
export const FETCH_TIMEOUT_MS = 10_000;

/**
 * Addresses that must never be fetched server-side: loopback, private and
 * shared address space, link-local (incl. the 169.254.169.254 cloud metadata
 * service), and the reserved ranges, for IPv4 and IPv6.
 *
 * Checked on the parsed address, not on the text. The URL parser already turns
 * `0x7f.1`, `2130706433` and `127.1` into `127.0.0.1`, and BlockList matches an
 * IPv4-mapped IPv6 address (`[::ffff:a9fe:a9fe]`) against the IPv4 ranges. The
 * IPv6 forms that carry an IPv4 address any other way (IPv4-compatible,
 * IPv4-translated, NAT64, 6to4, Teredo) are refused outright.
 *
 * This is a literal-address check, NOT rebinding-proof: a hostname resolving to
 * a private address still passes. Closing that needs resolution-and-pin at
 * connect time, which is not implemented yet (SECURITY.md).
 */
const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // shared address space (carrier-grade NAT)
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, incl. cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, incl. broadcast
] as const) {
  BLOCKED.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 96], // unspecified, loopback and IPv4-compatible
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48], // local-use NAT64
  ['::ffff:0:0:0', 96], // SIIT (IPv4-translated)
  ['2001::', 32], // Teredo
  ['2002::', 16], // 6to4
  ['fec0::', 10], // site-local (deprecated)
  ['100::', 64], // discard
  ['fc00::', 7], // unique-local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const) {
  BLOCKED.addSubnet(network, prefix, 'ipv6');
}

/** Whether a URL's hostname (as `URL.hostname` gives it) must not be fetched. */
function isBlockedHost(hostname: string): boolean {
  // RFC 6761: localhost and every name under it are loopback.
  if (/^(?:.+\.)?localhost\.?$/i.test(hostname)) return true;
  const address = hostname.replace(/^\[(.*)\]$/, '$1');
  const family = isIP(address);
  if (family === 4) return BLOCKED.check(address, 'ipv4');
  if (family === 6) return BLOCKED.check(address, 'ipv6');
  return false;
}

/**
 * Reject a URL that must not be fetched.
 *
 * Applied to every URL derived from PROVIDER-CONTROLLED metadata, not just the
 * first: an issuer is free to point its authorize/token endpoints anywhere, and
 * following that blindly turns a compromised provider into a request forgery
 * primitive against whatever the gateway can reach.
 */
export function assertFetchableUrl(raw: string, what: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new OAuthError(`${what} is not a valid URL: ${raw.slice(0, 120)}`);
  }
  if (u.protocol !== 'https:') {
    throw new OAuthError(`${what} must be https, got "${u.protocol}//" (${u.hostname})`);
  }
  if (isBlockedHost(u.hostname)) {
    throw new OAuthError(`${what} points at a private or loopback host (${u.hostname})`);
  }
  return u;
}

/**
 * GET a JSON document with every outbound guard this module applies.
 *
 * Exported because ID-token verification (issuer-keys.ts) fetches JWKS from
 * the same class of provider-controlled URL and must not reimplement the
 * timeout / no-redirect / not-a-document handling — a second copy is a second
 * place for one of them to go missing.
 *
 * Returns null for every "not here" outcome (network failure, timeout, redirect,
 * non-2xx, unparseable body) so callers can try the next candidate URL. Callers
 * that need to distinguish "absent" from "broken" must not use this.
 */
export async function fetchHardenedJson<T>(fetchImpl: FetchLike, url: string): Promise<T | null> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      // A timeout AND no redirect-following. Without the latter the host checks
      // above are theatre: a provider answers 302 -> http://169.254.169.254 and
      // fetch follows it, having passed every check on the original URL.
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    return null; // network failure, timeout, or blocked candidate is just "not here"
  }
  // A 3xx under redirect:'manual' is an opaque redirect, not a document.
  if (res.status >= 300 && res.status < 400) return null;
  if (!res.ok) return null;
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/**
 * Fetch and validate one issuer's RFC 8414 metadata.
 *
 * `required` names the fields the CALLER cannot proceed without: the client side
 * needs the authorize/token endpoints, ID-token verification needs `jwks_uri`.
 * A document is only accepted once it carries all of them, so a partial or
 * unrelated JSON document served at a well-known path does not read as success —
 * and the return type narrows to exactly what was demanded.
 *
 * Shared by both sides deliberately. The issuer-match check below (RFC 8414 §3.3)
 * is the whole reason: it must hold for token validation just as much as for the
 * connect flow, and a second implementation is where it would quietly not.
 */
export async function fetchAuthServerMetadata<K extends keyof AuthServerMetadata>(
  fetchImpl: FetchLike,
  issuer: string,
  required: readonly K[],
): Promise<WithRequired<AuthServerMetadata, K>> {
  let metadata: AuthServerMetadata | null = null;
  for (const url of authServerMetadataUrls(issuer)) {
    const doc = await fetchHardenedJson<AuthServerMetadata>(fetchImpl, url);
    if (doc && required.every((field) => doc[field] !== undefined)) {
      metadata = doc;
      break;
    }
  }

  if (!metadata) {
    throw new OAuthError(
      `No OAuth authorization-server metadata found for "${issuer}". ` +
        `The provider may not support OAuth discovery; a manually registered ` +
        `client would be required.`,
    );
  }

  // RFC 8414 §3.3: the document must self-identify as the issuer we asked for.
  // Without this, a redirect or a misconfigured host could hand back metadata
  // for a different authorization server and it would be used silently.
  if (!sameIssuer(metadata.issuer, issuer)) {
    throw new OAuthError(
      `Issuer mismatch: asked "${issuer}", metadata claims "${metadata.issuer}".`,
    );
  }

  return metadata as WithRequired<AuthServerMetadata, K>;
}

/**
 * Where a resource's RFC 9728 metadata may live, in spec order.
 *
 * RFC 9728 inserts the well-known segment between host and the resource's PATH:
 * `https://host/mcp/v1` → `https://host/.well-known/oauth-protected-resource/mcp/v1`.
 * Plenty of servers also answer at the bare root, and Roster only ever tried
 * that one.
 *
 * Google needs the spec form and serves nothing at the root, so the Gmail MCP
 * was undiscoverable: the root 404s, discovery falls back to treating the
 * origin as its own issuer, and `gmailmcp.googleapis.com` publishes no
 * authorization-server metadata either — so it failed with "provider may not
 * support OAuth" for a provider that supports it perfectly well.
 */
export function protectedResourceUrls(resourceUrl: string): string[] {
  const u = new URL(resourceUrl);
  const path = u.pathname.replace(/\/$/, '');
  const root = `${u.origin}/.well-known/oauth-protected-resource`;
  return path ? [`${root}${path}`, root] : [root];
}

/**
 * Do two issuer identifiers name the same authorization server?
 *
 * A single trailing slash is ignored, and nothing else is. Google needs this and
 * would otherwise be unreachable: the Gmail MCP's protected-resource document
 * advertises `https://accounts.google.com/`, while the metadata at that address
 * self-identifies as `https://accounts.google.com` — no slash. A byte-exact
 * comparison rejects Google's own pair of documents as a mismatch.
 *
 * Deliberately narrow. Case folding, default-port stripping, or comparing only
 * origins would each let a genuinely different issuer pass, and this check is
 * the thing standing between a redirect and silently trusting somebody else's
 * authorization server.
 *
 * Narrow, but not origin-only: the slash comes off ANY issuer, so a path-based
 * issuer matches its own trailing-slash form too — `https://idp/tenant/` and
 * `https://idp/tenant` are one server here. That needs an authorization server
 * treating those two as DIFFERENT tenants to matter, which no URL semantics
 * support and no provider does.
 *
 * Both callers get this: `discoverProvider` below, and `issuer-keys.ts`,
 * where the metadata's self-identification is what stops a host answering on
 * the issuer's behalf from pointing JWKS discovery at its own keys. The issuer
 * there is our own configuration rather than a provider's document, so the
 * relaxation is not reachable by anything a provider says.
 */
export function sameIssuer(a: string, b: string): boolean {
  const strip = (s: string) => s.replace(/\/$/, '');
  return strip(a) === strip(b);
}

/** Candidate metadata URLs for an issuer, in RFC 8414 order. */
export function authServerMetadataUrls(issuer: string): string[] {
  const u = new URL(issuer);
  const path = u.pathname.replace(/\/$/, '');
  const root = `${u.origin}/.well-known/oauth-authorization-server`;
  if (!path) return [root];
  // Spec form first (well-known before the issuer path), then the common
  // root-served form, then OIDC's layout.
  return [
    `${u.origin}/.well-known/oauth-authorization-server${path}`,
    root,
    `${issuer}/.well-known/openid-configuration`,
  ];
}

/**
 * Resolve a provider's OAuth configuration from its MCP URL alone.
 *
 * `upstreamUrl` is the MCP endpoint (e.g. https://mcp.linear.app/mcp); the
 * protected-resource document is served from the origin.
 */
export async function discoverProvider(
  fetchImpl: FetchLike,
  upstreamUrl: string,
): Promise<DiscoveredProvider> {
  const origin = new URL(upstreamUrl).origin;

  let prm: {
    resource?: string;
    authorization_servers?: string[];
    scopes_supported?: string[];
  } | null = null;
  for (const url of protectedResourceUrls(upstreamUrl)) {
    prm = await fetchHardenedJson(fetchImpl, url);
    if (prm) break;
  }

  // Without protected-resource metadata, fall back to treating the origin as
  // its own issuer — true for every MCP server seen so far, and the failure
  // mode is a clear 404 on the next hop rather than a silent wrong guess.
  const issuers = prm?.authorization_servers?.length ? prm.authorization_servers : [origin];
  const issuer = issuers[0] as string;
  // The issuer arrives from the provider's document, so it is untrusted input
  // even though the upstream URL itself is ours.
  assertFetchableUrl(issuer, 'authorization server');

  const metadata = await fetchAuthServerMetadata(fetchImpl, issuer, [
    'authorization_endpoint',
    'token_endpoint',
  ]);

  // Endpoints are the URLs users get redirected to and tokens get posted to.
  // Each is provider-controlled and must clear the same bar as the issuer.
  assertFetchableUrl(metadata.authorization_endpoint, 'authorization_endpoint');
  assertFetchableUrl(metadata.token_endpoint, 'token_endpoint');
  if (metadata.registration_endpoint) {
    assertFetchableUrl(metadata.registration_endpoint, 'registration_endpoint');
  }
  // Revocation posts the access token, the refresh token and any client secret,
  // so it clears the same bar as the endpoints that receive them on sign-in.
  if (metadata.revocation_endpoint) {
    assertFetchableUrl(metadata.revocation_endpoint, 'revocation_endpoint');
  }

  return {
    resource: prm?.resource ?? upstreamUrl,
    metadata,
    // Prefer the resource's advertised scopes: they describe what THIS resource
    // accepts, which can be narrower than everything the issuer supports.
    scopesSupported: prm?.scopes_supported ?? metadata.scopes_supported ?? [],
  };
}

/**
 * Resolve a provider's OAuth configuration from its authorization server alone.
 *
 * For a connector that reaches the provider's own API through an adapter
 * rather than an MCP server: there is no protected-resource document to read,
 * so the issuer is named by the connector (it is our configuration, not a
 * provider's document) and its RFC 8414 / OIDC metadata is read directly. No
 * `resource` is returned, because the token is for the provider's own API.
 */
export async function discoverAuthorizationServer(
  fetchImpl: FetchLike,
  issuer: string,
): Promise<DiscoveredProvider> {
  assertFetchableUrl(issuer, 'authorization server');
  const metadata = await fetchAuthServerMetadata(fetchImpl, issuer, [
    'authorization_endpoint',
    'token_endpoint',
  ]);
  assertFetchableUrl(metadata.authorization_endpoint, 'authorization_endpoint');
  assertFetchableUrl(metadata.token_endpoint, 'token_endpoint');
  if (metadata.registration_endpoint) {
    assertFetchableUrl(metadata.registration_endpoint, 'registration_endpoint');
  }
  // Revocation posts the access token, the refresh token and any client secret,
  // so it clears the same bar as the endpoints that receive them on sign-in.
  if (metadata.revocation_endpoint) {
    assertFetchableUrl(metadata.revocation_endpoint, 'revocation_endpoint');
  }
  return { metadata, scopesSupported: metadata.scopes_supported ?? [] };
}

/**
 * Discovery against the document shapes providers actually publish.
 *
 * Roster's discovery was written against Linear, which serves its
 * protected-resource metadata at the bare root and advertises an issuer with no
 * trailing slash. Both choices are legal and neither is required, and Google
 * makes the opposite choice on both counts — so the Gmail MCP was
 * undiscoverable, failing with "the provider may not support OAuth" for a
 * provider that supports it perfectly well.
 *
 * The shapes below are copied from live responses on 2026-08-08, not invented.
 */

import { describe, expect, it } from 'vitest';
import { discoverProvider, protectedResourceUrls, sameIssuer } from '../src/discovery';
import { OAuthError, type FetchLike } from '../src/types';

describe('protectedResourceUrls', () => {
  it('tries the RFC 9728 path form BEFORE the root', () => {
    // The spec inserts the well-known segment between host and resource path.
    expect(protectedResourceUrls('https://gmailmcp.googleapis.com/mcp/v1')).toEqual([
      'https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1',
      'https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource',
    ]);
  });

  it('tries only the root when the resource has no path', () => {
    expect(protectedResourceUrls('https://mcp.slack.com')).toEqual([
      'https://mcp.slack.com/.well-known/oauth-protected-resource',
    ]);
  });

  it('ignores a trailing slash on the resource', () => {
    expect(protectedResourceUrls('https://host/mcp/')[0]).toBe(
      'https://host/.well-known/oauth-protected-resource/mcp',
    );
  });

  it('treats a bare slash as no path at all', () => {
    // `new URL('https://host/').pathname` is '/', not '', so the trailing-slash
    // strip has to collapse it to nothing or we would try the root twice.
    expect(protectedResourceUrls('https://host/')).toEqual([
      'https://host/.well-known/oauth-protected-resource',
    ]);
  });
});

describe('sameIssuer', () => {
  it('accepts a difference of one trailing slash', () => {
    // Exactly Google's pair: the protected-resource document advertises the
    // slash, the metadata at that address does not.
    expect(sameIssuer('https://accounts.google.com/', 'https://accounts.google.com')).toBe(true);
  });

  it('still rejects a genuinely different issuer', () => {
    expect(sameIssuer('https://accounts.google.com', 'https://evil.example')).toBe(false);
  });

  it('does not relax anything else', () => {
    // Case folding and default-port stripping would each let a different issuer
    // through, and this check is what stands between a redirect and silently
    // trusting somebody else's authorization server.
    expect(sameIssuer('https://ACCOUNTS.google.com', 'https://accounts.google.com')).toBe(false);
    expect(sameIssuer('https://accounts.google.com:443', 'https://accounts.google.com')).toBe(
      false,
    );
    expect(sameIssuer('https://accounts.google.com/x', 'https://accounts.google.com')).toBe(false);
  });
});

/** Answers exactly as Google did on 2026-08-08, and 404s everywhere else. */
function googleShapedFetch(): { fetchImpl: FetchLike; tried: string[] } {
  const tried: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    tried.push(String(url));
    const json = (b: unknown) =>
      new Response(JSON.stringify(b), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    // Served ONLY at the path form. The root is a 404, which is what broke this.
    if (url === 'https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1') {
      return json({
        resource: 'https://gmailmcp.googleapis.com/mcp/v1',
        // Note the trailing slash — this is verbatim from Google.
        authorization_servers: ['https://accounts.google.com/'],
        bearer_methods_supported: ['header'],
        scopes_supported: [
          'https://www.googleapis.com/auth/gmail.readonly',
          'https://www.googleapis.com/auth/gmail.compose',
        ],
      });
    }
    if (url === 'https://accounts.google.com/.well-known/oauth-authorization-server') {
      return json({
        // And no trailing slash here. The two documents disagree, legally.
        issuer: 'https://accounts.google.com',
        authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        token_endpoint: 'https://oauth2.googleapis.com/token',
        revocation_endpoint: 'https://oauth2.googleapis.com/revoke',
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
      });
    }
    return new Response('not found', { status: 404 });
  };
  return { fetchImpl, tried };
}

describe('discovering the Gmail MCP server', () => {
  it('finds the authorization server despite both quirks', async () => {
    const { fetchImpl } = googleShapedFetch();
    const found = await discoverProvider(fetchImpl, 'https://gmailmcp.googleapis.com/mcp/v1');

    expect(found.metadata.issuer).toBe('https://accounts.google.com');
    expect(found.metadata.token_endpoint).toBe('https://oauth2.googleapis.com/token');
    expect(found.metadata.revocation_endpoint).toBe('https://oauth2.googleapis.com/revoke');
    expect(found.resource).toBe('https://gmailmcp.googleapis.com/mcp/v1');
  });

  it('prefers the resource scopes, which are narrower than the issuer would offer', async () => {
    const { fetchImpl } = googleShapedFetch();
    const found = await discoverProvider(fetchImpl, 'https://gmailmcp.googleapis.com/mcp/v1');
    expect(found.scopesSupported).toEqual([
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.compose',
    ]);
  });

  it('notices no registration endpoint, so the connector must be static', async () => {
    const { fetchImpl } = googleShapedFetch();
    const found = await discoverProvider(fetchImpl, 'https://gmailmcp.googleapis.com/mcp/v1');
    expect(found.metadata.registration_endpoint).toBeUndefined();
  });
});

describe('the Linear shape still works', () => {
  /** Root-served metadata, issuer with no trailing slash — the original case. */
  const linearish: FetchLike = async (url) => {
    const json = (b: unknown) =>
      new Response(JSON.stringify(b), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    if (url === 'https://mcp.linear.app/.well-known/oauth-protected-resource') {
      return json({
        resource: 'https://mcp.linear.app/mcp',
        authorization_servers: ['https://mcp.linear.app'],
        scopes_supported: ['read', 'write'],
      });
    }
    if (url === 'https://mcp.linear.app/.well-known/oauth-authorization-server') {
      return json({
        issuer: 'https://mcp.linear.app',
        authorization_endpoint: 'https://mcp.linear.app/authorize',
        token_endpoint: 'https://mcp.linear.app/token',
        registration_endpoint: 'https://mcp.linear.app/register',
      });
    }
    return new Response('not found', { status: 404 });
  };

  it('still discovers a root-served provider', async () => {
    const found = await discoverProvider(linearish, 'https://mcp.linear.app/mcp');
    expect(found.metadata.issuer).toBe('https://mcp.linear.app');
    expect(found.metadata.registration_endpoint).toBe('https://mcp.linear.app/register');
  });
});

describe('the issuer check still protects against substitution', () => {
  it('refuses metadata that names a different issuer', async () => {
    const impostor: FetchLike = async (url) => {
      const json = (b: unknown) =>
        new Response(JSON.stringify(b), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      if (String(url).includes('oauth-protected-resource')) {
        return json({
          resource: 'https://host/mcp',
          authorization_servers: ['https://issuer.example'],
        });
      }
      return json({
        // Claims to be someone else entirely — the attack RFC 8414 §3.3 exists
        // to stop, and the trailing-slash relaxation must not open it.
        issuer: 'https://attacker.example',
        authorization_endpoint: 'https://attacker.example/authorize',
        token_endpoint: 'https://attacker.example/token',
      });
    };

    await expect(discoverProvider(impostor, 'https://host/mcp')).rejects.toThrow(OAuthError);
    await expect(discoverProvider(impostor, 'https://host/mcp')).rejects.toThrow(/Issuer mismatch/);
  });
});

describe('the revocation endpoint clears the same bar as the others', () => {
  // Revocation posts the access token, the refresh token and any client secret.
  const withRevocation =
    (revocation: string): FetchLike =>
    async (url) => {
      const json = (b: unknown) =>
        new Response(JSON.stringify(b), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource') {
        return json({
          resource: 'https://mcp.example.com/mcp',
          authorization_servers: ['https://mcp.example.com'],
        });
      }
      if (url === 'https://mcp.example.com/.well-known/oauth-authorization-server') {
        return json({
          issuer: 'https://mcp.example.com',
          authorization_endpoint: 'https://mcp.example.com/authorize',
          token_endpoint: 'https://mcp.example.com/token',
          revocation_endpoint: revocation,
        });
      }
      return new Response('not found', { status: 404 });
    };

  it('accepts a public https revocation endpoint', async () => {
    const found = await discoverProvider(
      withRevocation('https://mcp.example.com/revoke'),
      'https://mcp.example.com/mcp',
    );
    expect(found.metadata.revocation_endpoint).toBe('https://mcp.example.com/revoke');
  });

  it('refuses one on plain http or a private address', async () => {
    for (const bad of ['http://mcp.example.com/revoke', 'https://169.254.169.254/revoke']) {
      await expect(
        discoverProvider(withRevocation(bad), 'https://mcp.example.com/mcp'),
        bad,
      ).rejects.toBeInstanceOf(OAuthError);
    }
  });
});

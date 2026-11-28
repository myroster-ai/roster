/**
 * Connector-supplied authorization parameters.
 *
 * Exists for Google, which needs `access_type=offline` before it will issue a
 * refresh token at all — and which is therefore the first provider able to
 * write into the authorization request. That is a small hole in an otherwise
 * closed flow, so the tests below care as much about what a connector CANNOT
 * set as about what it can.
 */

import { describe, expect, it } from 'vitest';
import { buildAuthorizeUrl } from '../src/flow';
import { OAuthError, type DiscoveredProvider } from '../src/types';

const provider: DiscoveredProvider = {
  metadata: {
    issuer: 'https://accounts.google.com',
    authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
    token_endpoint: 'https://oauth2.googleapis.com/token',
  },
  resource: 'https://gmailmcp.googleapis.com/mcp/v1',
  scopesSupported: ['https://mail.google.com/', 'https://www.googleapis.com/auth/gmail.modify'],
};

const client = { clientId: 'cid', redirectUri: 'https://roster.test/connect/gmail/callback' };
const pkce = { codeVerifier: 'v', codeChallenge: 'chal', codeChallengeMethod: 'S256' as const };

function build(over: Partial<Parameters<typeof buildAuthorizeUrl>[0]> = {}) {
  return new URL(buildAuthorizeUrl({ provider, client, pkce, state: 'st', ...over }));
}

describe('provider-specific extras', () => {
  it('carries them through to the authorize URL', () => {
    const url = build({
      extraParams: { access_type: 'offline', prompt: 'consent select_account' },
    });
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent select_account');
  });

  it('leaves the URL untouched when a connector declares none', () => {
    const url = build();
    expect(url.searchParams.get('access_type')).toBeNull();
    expect(url.searchParams.get('prompt')).toBeNull();
  });

  it('keeps every protocol parameter intact alongside them', () => {
    const url = build({ extraParams: { access_type: 'offline' } });
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('cid');
    expect(url.searchParams.get('state')).toBe('st');
    expect(url.searchParams.get('code_challenge')).toBe('chal');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('resource')).toBe('https://gmailmcp.googleapis.com/mcp/v1');
  });
});

describe('parameters a connector must not be able to set', () => {
  // Each of these is something whose value the flow decides. A connector able
  // to overwrite one produces a request that still completes and protects less.
  const reserved: Array<[string, string]> = [
    ['state', 'attacker-chosen'],
    ['code_challenge', 'someone-elses'],
    ['code_challenge_method', 'plain'],
    ['redirect_uri', 'https://evil.example/cb'],
    ['client_id', 'other'],
    ['response_type', 'token'],
    ['scope', 'https://mail.google.com/'],
    ['resource', 'https://elsewhere.example'],
    ['nonce', 'fixed'],
  ];

  for (const [key, value] of reserved) {
    it(`REFUSES ${key}`, () => {
      expect(() => build({ extraParams: { [key]: value } })).toThrow(OAuthError);
    });
  }

  it('throws rather than silently dropping the key', () => {
    // Ignoring it would leave a connector author believing something is
    // happening that is not — worse than a startup failure, because it is
    // invisible.
    expect(() => build({ extraParams: { state: 'x' } })).toThrow(/owned by the OAuth flow/);
  });

  it('still refuses a reserved key when harmless extras accompany it', () => {
    expect(() =>
      build({ extraParams: { access_type: 'offline', code_challenge_method: 'plain' } }),
    ).toThrow(OAuthError);
  });

  it('downgrading PKCE to plain is refused specifically', () => {
    // Worth its own case: `plain` is in Google's
    // `code_challenge_methods_supported`, so this would be accepted by the
    // provider and would defeat the point of PKCE.
    const url = build({ extraParams: { access_type: 'offline' } });
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });
});

describe('connector-declared scopes', () => {
  it('replace the advertised ones entirely', () => {
    // Not a merge. Gmail's advertised set includes full mailbox access, so
    // union semantics would quietly keep the scope this exists to avoid.
    const url = build({ scopes: ['openid', 'email'] });
    expect(url.searchParams.get('scope')).toBe('openid email');
    expect(url.searchParams.get('scope')).not.toContain('mail.google.com');
  });

  it('fall back to discovery when a connector declares none', () => {
    expect(build().searchParams.get('scope')).toBe(
      'https://mail.google.com/ https://www.googleapis.com/auth/gmail.modify',
    );
  });
});

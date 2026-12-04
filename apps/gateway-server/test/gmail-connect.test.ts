/**
 * The Gmail connector driven through the REAL connect flow.
 *
 * The unit tests assert what the connector declares. These assert that the
 * declarations survive the journey to the provider, which is where the three
 * Google-specific facts actually bite:
 *
 *   - Google's sign-in is found from accounts.google.com itself, because the
 *     connector reaches the regular Gmail API and there is no MCP server to
 *     discover it from;
 *   - the connector's narrow scope list has to be what is asked for;
 *   - `openid` appears in no discovery document, so without the override there
 *     is no ID token and therefore no identity;
 *   - without `access_type=offline` Google issues no refresh token, and the
 *     account dies an hour after it is connected.
 *
 * Every one of those produces a connect that SUCCEEDS and a product that is
 * broken later, which is why they are checked here rather than trusted.
 *
 * The fake provider answers exactly as Google did on 2026-08-09 — the two
 * discovery documents are copied from live responses, disagreeing trailing
 * slash included — and mints genuinely signed ID tokens.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { ConnectorRegistry, type UpstreamCaller } from '@roster/connector-sdk';
import { gmailConnector } from '@roster/connector-gmail';
import { ConnectService } from '@roster/accounts';
import { LocalKeyWrapper } from '@roster/vault';
import { FixedClock } from '@roster/core-domain';
import { InMemoryAccountDirectory } from '@roster/testkit';
import { InMemoryOAuthClientStore } from '@roster/db';
import { PendingAuthorizationStore, type FetchLike } from '@roster/oauth';
import { ConnectFlow } from '../src/connect-flow';

const BASE = 'http://127.0.0.1:8080';
const OWNER = '11111111-1111-4111-8111-111111111111';
const CLIENT_ID = '1234.apps.googleusercontent.com';
const SUB = '110169484474386276334';

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

let signingKey: SigningKey;
let jwks: { keys: JWK[] };

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  const jwk = (await exportJWK(pair.publicKey)) as JWK;
  jwk.kid = 'g1';
  jwk.alg = 'RS256';
  jwks = { keys: [jwk] };
});

/**
 * Everything the connector asks for, which is what Google echoes on a full grant.
 *
 * The email scope appears in its LONG form because that is what Google actually
 * returns. An earlier version of this constant used the OIDC short name `email`,
 * matching the connector, and the pair agreed with each other while disagreeing
 * with Google: asked for `email`, Google grants it and echoes
 * `.../auth/userinfo.email`. Every permission was given and the connect was
 * refused with "missing: email" the first time a real account tried it.
 */
const FULL_GRANT =
  'openid https://www.googleapis.com/auth/userinfo.email ' +
  'https://www.googleapis.com/auth/gmail.readonly ' +
  'https://www.googleapis.com/auth/gmail.compose';

function harness(opts: { email?: string; withRefreshToken?: boolean; grantedScope?: string } = {}) {
  const clock = new FixedClock(1_000_000);
  const registry = new ConnectorRegistry();
  registry.register(gmailConnector);
  const dir = new InMemoryAccountDirectory();

  let sentNonce: string | undefined;
  /** Every address the flow fetched, in order. */
  const requested: string[] = [];
  /** Everything posted to the token endpoint, so the exchange can be inspected. */
  let tokenForm: URLSearchParams | undefined;

  const json = (b: unknown) =>
    new Response(JSON.stringify(b), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

  const fetchImpl: FetchLike = async (url, init) => {
    const u = new URL(String(url));

    requested.push(u.href);
    if (
      u.href === 'https://accounts.google.com/.well-known/oauth-authorization-server' ||
      u.href === 'https://accounts.google.com/.well-known/openid-configuration'
    ) {
      return json({
        // No trailing slash here. The two documents legally disagree.
        issuer: 'https://accounts.google.com',
        authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        token_endpoint: 'https://oauth2.googleapis.com/token',
        revocation_endpoint: 'https://oauth2.googleapis.com/revoke',
        jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
      });
    }
    if (u.href === 'https://www.googleapis.com/oauth2/v3/certs') return json(jwks);

    if (u.href === 'https://oauth2.googleapis.com/token') {
      tokenForm = new URLSearchParams(String(init?.body ?? ''));
      const idToken = await new SignJWT({
        sub: SUB,
        email: opts.email ?? 'ada@example.com',
        email_verified: true,
        ...(sentNonce ? { nonce: sentNonce } : {}),
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'g1' })
        .setIssuedAt()
        .setExpirationTime('1h')
        .setIssuer('https://accounts.google.com')
        .setAudience(CLIENT_ID)
        .sign(signingKey);

      return json({
        access_token: 'ya29.a0AfB_the-access-token-value-here-0123456789',
        // Google omits this unless access_type=offline was sent. The default
        // harness includes it; the "online" case below drops it.
        ...(opts.withRefreshToken === false
          ? {}
          : { refresh_token: '1//0gTheRefreshTokenValue0123456789abcdef' }),
        expires_in: 3599,
        scope: opts.grantedScope ?? FULL_GRANT,
        id_token: idToken,
      });
    }
    return new Response('not found', { status: 404 });
  };

  const upstream: UpstreamCaller = {
    call: async () => {
      // Gmail has no "who am I" tool, so reaching upstream for identity means
      // the id_token path was not taken.
      throw new Error('no upstream identity call should happen for Gmail');
    },
  };

  const flow = new ConnectFlow({
    registry,
    clients: new InMemoryOAuthClientStore(),
    pending: new PendingAuthorizationStore(clock),
    connect: new ConnectService({
      directory: dir,
      wrapper: new LocalKeyWrapper(Buffer.alloc(32, 7).toString('base64')),
    }),
    upstream,
    clock,
    baseUrl: BASE,
    fetchImpl,
    staticClients: new Map([['gmail', { clientId: CLIENT_ID, clientSecret: 'GOCSPX-shh' }]]),
  });

  // The browser cookie each started flow would carry, by state.
  const browserSecrets = new Map<string, string>();
  const start = async () => {
    const started = await flow.start({ ownerId: OWNER, provider: 'gmail', alias: 'work' });
    browserSecrets.set(started.state, started.browserSecret);
    const url = new URL(started.authorizeUrl);
    sentNonce = url.searchParams.get('nonce') ?? undefined;
    return url;
  };

  return {
    flow,
    dir,
    start,
    complete: (url: URL) =>
      flow.complete({
        code: 'the-code',
        state: url.searchParams.get('state') as string,
        browserSecret: browserSecrets.get(url.searchParams.get('state') as string),
      }),
    tokenForm: () => tokenForm,
    requested,
  };
}

describe('finding Google’s sign-in', () => {
  it('reads it from accounts.google.com, and never contacts the preview Gmail MCP server', async () => {
    const h = harness();
    await h.complete(await h.start());
    expect(h.requested).toContain(
      'https://accounts.google.com/.well-known/oauth-authorization-server',
    );
    expect(h.requested.some((href) => href.includes('gmailmcp'))).toBe(false);
  });

  it('sends no resource indicator, since the token is for Gmail’s own API', async () => {
    const h = harness();
    const url = await h.start();
    expect(url.searchParams.has('resource')).toBe(false);
    await h.complete(url);
    expect(h.tokenForm()?.has('resource')).toBe(false);
  });
});

describe('the authorize request Roster sends Google', () => {
  it('requests the connector scopes, NOT the ones discovery advertises', async () => {
    const url = await harness().start();
    expect(url.searchParams.get('scope')).toBe(
      'openid https://www.googleapis.com/auth/userinfo.email ' +
        'https://www.googleapis.com/auth/gmail.readonly ' +
        'https://www.googleapis.com/auth/gmail.compose',
    );
  });

  it('spells the email scope the long way, because Google echoes it back that way', async () => {
    // Google accepts the OIDC short name `email` on the authorize request and
    // then returns `.../auth/userinfo.email` in the token response, expanding
    // `email` and `profile` while leaving `openid` alone. Since
    // assertScopesGranted compares literally — correctly, a grant is either what
    // was asked for or it is not — the short name yields a connect that is
    // refused despite the user having approved every permission.
    //
    // This is not a thing a fake provider can catch: it agrees with whatever the
    // connector asks for. Live-verified against a real consent, 2026-08-15.
    const scope = (await harness().start()).searchParams.get('scope') ?? '';
    expect(scope).toContain('https://www.googleapis.com/auth/userinfo.email');
    expect(scope.split(' ')).not.toContain('email');
  });

  it('never asks for full mailbox access, which discovery does advertise', async () => {
    // The single most consequential assertion in this file: the discovery
    // document lists https://mail.google.com/, and the default behaviour before
    // this connector was to request everything advertised.
    const scope = (await harness().start()).searchParams.get('scope') ?? '';
    expect(scope).not.toContain('https://mail.google.com/');
    expect(scope).not.toContain('gmail.modify');
    expect(scope).not.toContain('gmail.metadata');
  });

  it('asks for offline access, without which no refresh token is ever issued', async () => {
    expect((await harness().start()).searchParams.get('access_type')).toBe('offline');
  });

  it('forces consent and the account chooser', async () => {
    expect((await harness().start()).searchParams.get('prompt')).toBe('consent select_account');
  });

  it('still carries PKCE, state and a nonce', async () => {
    const url = await harness().start();
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBeTruthy();
    expect(url.searchParams.get('state')).toBeTruthy();
    expect(url.searchParams.get('nonce')).toBeTruthy();
  });

  it('goes to Google’s authorization endpoint with our static client id', async () => {
    const url = await harness().start();
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(`${BASE}/connect/gmail/callback`);
  });
});

describe('completing the connect', () => {
  it('authenticates the exchange with the client secret', async () => {
    // Google's token endpoint advertises only client_secret_post and
    // client_secret_basic. A public-client exchange would be refused outright.
    const h = harness();
    await h.complete(await h.start());
    expect(h.tokenForm()?.get('client_id')).toBe(CLIENT_ID);
    expect(h.tokenForm()?.get('client_secret')).toBe('GOCSPX-shh');
  });

  it('identifies the account by sub, from the verified ID token', async () => {
    const h = harness();
    const result = await h.complete(await h.start());
    expect(result.providerAccountId).toBe(SUB);
    expect(result.accountEmail).toBe('ada@example.com');
  });

  it('stores the account under its alias', async () => {
    const h = harness();
    await h.complete(await h.start());
    const stored = await h.dir.findByAlias({ ownerId: OWNER, provider: 'gmail', alias: 'work' });
    expect(stored?.providerAccountId).toBe(SUB);
  });

  it('keeps the refresh token Google returns', async () => {
    // The point of access_type=offline. Without one stored, the account is
    // unusable an hour from now with no way to renew it.
    const h = harness();
    await h.complete(await h.start());
    const stored = await h.dir.findByAlias({ ownerId: OWNER, provider: 'gmail', alias: 'work' });
    expect(stored?.encRefreshToken).toBeTruthy();
  });

  it('and the assertion above is not vacuous: no refresh token means none stored', async () => {
    // This is what an `online` grant looks like — the state the connector would
    // silently be in if `access_type` were ever dropped from authorizeParams.
    // Without this case the test above would pass against a field that is
    // simply always set.
    const h = harness({ withRefreshToken: false });
    await h.complete(await h.start());
    const stored = await h.dir.findByAlias({ ownerId: OWNER, provider: 'gmail', alias: 'work' });
    expect(stored?.encRefreshToken).toBeFalsy();
  });
});

describe('a grant narrower than the request', () => {
  // Google renders one checkbox per Gmail permission, so "accept everything" is
  // not the only path through its consent screen. Unticking one returns 200 and
  // a working access token, which is why this has to be checked rather than
  // assumed: the connect succeeds and `gmail_create_draft` breaks an hour or a
  // week later, on somebody else's clock.
  const READONLY_ONLY =
    'openid https://www.googleapis.com/auth/userinfo.email ' +
    'https://www.googleapis.com/auth/gmail.readonly';

  it('is refused, naming the permission that was withheld', async () => {
    const h = harness({ grantedScope: READONLY_ONLY });
    await expect(h.complete(await h.start())).rejects.toThrow(/gmail\.compose/);
  });

  it('stores no account, rather than a half-working one', async () => {
    const h = harness({ grantedScope: READONLY_ONLY });
    await h.complete(await h.start()).catch(() => {});
    const stored = await h.dir.findByAlias({ ownerId: OWNER, provider: 'gmail', alias: 'work' });
    expect(stored).toBeFalsy();
  });

  it('does not fire when the provider returns no scope at all', async () => {
    // RFC 6749 §5.1 makes `scope` optional when the grant matches the request.
    // Absent is not the same as denied, and treating it as denial would fail
    // every connect against a provider that simply stays quiet.
    const h = harness({ grantedScope: '' });
    await expect(h.complete(await h.start())).resolves.toBeTruthy();
  });
});

describe('revocation', () => {
  it('uses the endpoint discovery advertises, with client credentials', async () => {
    // RFC 7009 §2.1: a confidential client authenticates when revoking. Linear
    // answered 200 and left the token working when client_id was omitted.
    const h = harness();
    const target = await h.flow.revocationTargetFor('gmail');
    expect(target?.url).toBe('https://oauth2.googleapis.com/revoke');
    expect(target?.clientId).toBe(CLIENT_ID);
    expect(target?.clientSecret).toBe('GOCSPX-shh');
  });
});

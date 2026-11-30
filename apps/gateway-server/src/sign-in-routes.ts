/**
 * The HTTP side of browser sign-in (see sign-in.ts for what it is and why).
 *
 *   GET  /.well-known/oauth-protected-resource/mcp   which server signs people in
 *   GET  /.well-known/oauth-authorization-server     where its endpoints are
 *   POST /register     an app introduces itself
 *   GET  /authorize    the app sends the person here: shows the sign-in page
 *   POST /sign-in      the person submits the page
 *   POST /token        the app trades the code, and later renews
 *
 * All of them answer without credentials, because they are how credentials are
 * obtained. They exist only when sign-in is switched on (`ROSTER_SIGN_IN_KEY`).
 *
 * Everything except `/sign-in` is the MCP SDK's own router: checking the app
 * and its return address, the PKCE comparison, the error formats and the two
 * metadata documents are its code, not a second copy of it here.
 *
 * NO RATE LIMIT is applied, and that is a decision, not an omission. The SDK's
 * limiters count per client address. Roster runs behind a proxy or a tunnel and
 * is not told which one to trust, so it sees one address for everybody, and a
 * per-address limit becomes one shared allowance: a stranger who spends it
 * stops every signed-in app from renewing. Guessing is not what a limit would
 * stop either: codes and API tokens are 256 random bits. So each cost a
 * stranger can impose is bounded where it arises instead: registering stores
 * nothing, renewing is one signature check, an open sign-in page is not stored
 * at all (its form carries the request, signed), and text from a request
 * reaches the log only cut short. An independent review found a page store and
 * a log line a stranger could abuse in the first version; a new endpoint needs
 * the same look.
 */

import { createHash } from 'node:crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import {
  createOAuthMetadata,
  mcpAuthMetadataRouter,
  mcpAuthRouter,
  type AuthRouterOptions,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { escapeHtml } from './connect-routes.js';
import {
  LOOPBACK_ORIGINS,
  SIGN_IN_APPS,
  SIGN_IN_DAYS,
  returnLabel,
  withIssuer,
  type BrowserSignIn,
} from './sign-in.js';

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;max-width:30rem;margin:4rem auto;padding:0 1rem;color:#18181b}
h1{font-size:1.5rem}
label{display:block;font-weight:600;margin-top:1.5rem}
input{font:inherit;width:100%;box-sizing:border-box;margin-top:.4rem;padding:.55rem .65rem;border:1px solid #a1a1aa;border-radius:.4rem}
button{font:inherit;font-weight:600;margin-top:1rem;padding:.55rem 1.1rem;border:0;border-radius:.4rem;background:#18181b;color:#fff;cursor:pointer}
code{background:#f4f4f5;padding:.15rem .35rem;border-radius:.25rem}
.hint,.note{color:#52525b;font-size:.9rem}
.note{margin-top:2rem}
.error{background:#fef2f2;border:1px solid #fca5a5;border-radius:.4rem;padding:.6rem .8rem}`;

/**
 * What the sign-in page may load and where its form may go.
 *
 * The page takes a credential, so it gets the strictest policy that still
 * works: no scripts at all, the one stylesheet above (named by its hash), and
 * no framing by another site. `form-action` has to name the app's address as
 * well as our own, because browsers apply it to the redirect that follows the
 * form, and that redirect is the whole point.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  `style-src 'sha256-${createHash('sha256').update(STYLE).digest('base64')}'`,
  "img-src 'self'",
  `form-action 'self' ${[
    ...SIGN_IN_APPS.flatMap((app) => app.redirect_uris).map((uri) => new URL(uri).origin),
    ...LOOPBACK_ORIGINS,
  ].join(' ')}`,
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join('; ');

function send(res: Response, status: number, title: string, body: string): void {
  res
    .status(status)
    .set({
      // The page carries a one-time id, and its answer carries a code.
      'Cache-Control': 'no-store',
      'Content-Security-Policy': CONTENT_SECURITY_POLICY,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    })
    .type('html')
    .send(
      `<!doctype html><html lang="en"><meta charset="utf-8">` +
        `<meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<title>${escapeHtml(title)}</title><style>${STYLE}</style>` +
        `<h1>${escapeHtml(title)}</h1>${body}</html>`,
    );
}

/**
 * The sign-in page.
 *
 * It names the site the person is sent back to, because that address is the one
 * fact about the asking app that Roster has checked. Everything interpolated is
 * escaped, including the values that only this code produces.
 */
function signInForm(pageId: string, returnsTo: string, problem?: string): string {
  return (
    (problem ? `<p class="error" role="alert">${escapeHtml(problem)}</p>` : '') +
    `<p>An app is asking to use this Roster as you. After you sign in, you are sent back to
     <strong>${escapeHtml(returnsTo)}</strong>.</p>
     <form method="post" action="/sign-in">
       <input type="hidden" name="page" value="${escapeHtml(pageId)}">
       <label for="token">Your Roster token</label>
       <input id="token" name="token" type="password" autocomplete="off"
         autocapitalize="off" spellcheck="false" placeholder="rst_…" required autofocus>
       <p class="hint">It starts with <code>rst_</code>. The person who runs this Roster gave it to you.</p>
       <button type="submit">Sign in</button>
     </form>
     <p class="note">Continue only if you added this Roster to the app yourself, a moment ago.
     The sign-in lasts ${SIGN_IN_DAYS} days, and ends sooner if your token is replaced.</p>`
  );
}

const START_AGAIN = `<p>Go back to the app and connect Roster again.</p>`;

export function createSignInRouter(signIn: BrowserSignIn): Router {
  const router = Router();

  const provider: OAuthServerProvider = {
    clientsStore: signIn.clientsStore,

    async authorize(client, params, res) {
      // Reached only after the SDK has checked that the app is known and that
      // the return address is its registered one. A refusal thrown here is sent
      // back to the app at that address.
      const pageId = await signIn.begin({
        clientId: client.client_id,
        returnAddress: params.redirectUri,
        codeChallenge: params.codeChallenge,
        state: params.state,
        resource: params.resource,
      });
      send(
        res as unknown as Response,
        200,
        'Sign in to Roster',
        signInForm(pageId, returnLabel(params.redirectUri, client.client_name)),
      );
    },

    async challengeForAuthorizationCode(client, code) {
      return signIn.challengeFor(client.client_id, code);
    },

    exchangeAuthorizationCode(client, code, _codeVerifier, redirectUri, resource) {
      return signIn.redeem(client.client_id, code, redirectUri, resource);
    },

    exchangeRefreshToken(client, refreshToken, _scopes, resource) {
      return signIn.renew(client.client_id, refreshToken, resource);
    },

    async verifyAccessToken(token) {
      const grant = await signIn.describe(token);
      return {
        token,
        clientId: grant.clientId,
        scopes: [],
        expiresAt: grant.expiresAt,
        resource: new URL(signIn.resource),
      };
    },
  };

  const options: AuthRouterOptions = {
    provider,
    issuerUrl: new URL(signIn.issuer),
    resourceServerUrl: new URL(signIn.resource),
    resourceName: 'Roster',
    // Claude asks for this scope when a server lists it, as its way of asking
    // for a refresh token. Roster has no other scopes and issues the refresh
    // token whether or not it is asked.
    scopesSupported: ['offline_access'],
    // See the top of this file.
    authorizationOptions: { rateLimit: false },
    clientRegistrationOptions: { rateLimit: false },
    tokenOptions: { rateLimit: false },
  };

  // Every answer to /authorize that sends the person back to the app carries
  // this Roster's name (RFC 9207). The SDK writes the refusals it sends back,
  // so its redirects are given the name here; the sign-in itself adds it in
  // `submit`. Everything /authorize redirects to is an app's registered return
  // address: the SDK answers anything else with a page, not a redirect.
  router.use('/authorize', (_req: Request, res: Response, next: NextFunction) => {
    const redirect = res.redirect.bind(res) as (status: number, address: string) => void;
    res.redirect = ((status: number, address: string) =>
      redirect(status, withIssuer(address, signIn.issuer))) as unknown as Response['redirect'];
    next();
  });

  // The SDK's metadata, plus the line that says the name is there. ChatGPT
  // uses its one fixed return address only for a server that says so. Mounted
  // first, so it answers instead of the SDK's own copy of the same document.
  router.use(
    mcpAuthMetadataRouter({
      oauthMetadata: {
        ...createOAuthMetadata(options),
        authorization_response_iss_parameter_supported: true,
      },
      resourceServerUrl: new URL(signIn.resource),
      scopesSupported: options.scopesSupported,
      resourceName: options.resourceName,
    }),
  );
  router.use(mcpAuthRouter(options));

  router.post(
    '/sign-in',
    express.urlencoded({ extended: false, limit: '8kb' }),
    (req: Request, res: Response, next: NextFunction) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const pageId = typeof body.page === 'string' ? body.page : '';
      const token = typeof body.token === 'string' ? body.token : '';

      signIn
        .submit(pageId, token)
        .then((result) => {
          switch (result.kind) {
            case 'signed-in':
              // 303, so the browser follows with a GET whatever it did to get here.
              res.set('Cache-Control', 'no-store').redirect(303, result.redirectTo);
              return;
            case 'wrong-token':
              send(
                res,
                403,
                'Sign in to Roster',
                signInForm(
                  pageId,
                  result.returnsTo,
                  'That is not a token for this Roster. Check it with the person who runs it.',
                ),
              );
              return;
            case 'expired':
              // One message for a missing, altered or expired page.
              send(
                res,
                400,
                'Sign-in page expired',
                `<p>This page was open for too long.</p>${START_AGAIN}`,
              );
              return;
          }
        })
        .catch(next);
    },
  );

  return router;
}

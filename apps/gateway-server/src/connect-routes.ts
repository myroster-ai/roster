/**
 * Browser-facing connect endpoints.
 *
 *   GET /connect?t=<ticket>                 -> 302 to the provider's consent page
 *   GET /connect/:provider?alias=business   -> same, for an AUTHENTICATED caller
 *   GET /connect/:provider/callback         -> exchanges the code, stores the account
 *
 * The two entry points differ only in where the owner comes from, and both
 * exist because a browser and an MCP client cannot authenticate the same way:
 *
 *   /connect?t=            the owner was fixed when the ticket was minted, in
 *                          an authenticated tool call. This is what a human
 *                          actually clicks, because a navigation cannot carry
 *                          an `Authorization` header.
 *   /connect/:provider     the owner comes from the caller's API token.
 *                          Reachable by curl and by anything holding a token;
 *                          in dev mode, where DevOwnerResolver needs no header,
 *                          it is also loadable directly in a browser.
 *
 * These are the only Roster routes a human loads directly, so they answer in
 * HTML rather than JSON. Nothing here echoes a query parameter back into the
 * page without escaping, and no branch renders a token: the access token exists
 * only inside ConnectFlow.
 */

import { Router, type Request, type Response } from 'express';
import { redactSecrets } from '@roster/redaction';
import type { ConnectFlow } from './connect-flow';
import type { OwnerResolver } from './auth';
import { UnauthenticatedError } from './auth';

/** Minimal HTML escaping — every interpolated value below is untrusted. */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function page(title: string, body: string): string {
  return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem}
code{background:#f4f4f5;padding:.15rem .35rem;border-radius:.25rem}</style>
<h1>${escapeHtml(title)}</h1>${body}`;
}

export function createConnectRouter(flow: ConnectFlow, resolver: OwnerResolver): Router {
  const router = Router();

  /**
   * The browser entry point: redeem a one-time ticket for a redirect.
   *
   * Unauthenticated BY DESIGN, and the reason is worth stating because "exempt
   * the route from auth" is otherwise exactly the wrong instinct here. This
   * route does not decide anything. The owner was fixed when the ticket was
   * minted, inside an authenticated tool call, and is recorded server-side
   * against the `state` embedded in the URL we are about to redirect to. A
   * visitor who presents a ticket cannot influence whose account this becomes;
   * they can only cause a redirect that was already fully determined.
   *
   * Mounted at `/connect` rather than `/connect/<something>` so it can never
   * shadow `/connect/:provider` for a connector whose id collides.
   */
  router.get('/connect', (req: Request, res: Response) => {
    const ticket = typeof req.query.t === 'string' ? req.query.t : '';
    const authorizeUrl = ticket ? flow.redeemTicket(ticket) : undefined;
    if (!authorizeUrl) {
      // One message for missing, unknown, expired and already-used. The
      // distinctions are only useful to someone probing tickets.
      res
        .status(400)
        .type('html')
        .send(
          page(
            'Link expired',
            `<p>This connection link is no longer valid — they are single-use and
             short-lived. Ask for a new one and open it straight away.</p>`,
          ),
        );
      return;
    }
    // The Location carries the OAuth `state`. Nothing in front of us should
    // keep a copy of it, and there is nothing to gain from a cached redirect
    // when the ticket behind it has already been consumed.
    res.set('Cache-Control', 'no-store').redirect(302, authorizeUrl);
  });

  router.get('/connect/:provider', (req: Request, res: Response) => {
    void (async () => {
      try {
        // The owner comes from the authenticated caller, never from the URL:
        // an owner accepted as a query parameter would let anyone attach an
        // account to anyone else.
        const ownerId = await resolver.resolve(req.headers as Record<string, string | undefined>);
        const provider = String(req.params.provider);
        const alias = typeof req.query.alias === 'string' ? req.query.alias : '';
        const { authorizeUrl } = await flow.start({ ownerId, provider, alias });
        res.redirect(302, authorizeUrl);
      } catch (err) {
        respondError(res, err);
      }
    })();
  });

  router.get('/connect/:provider/callback', (req: Request, res: Response) => {
    void (async () => {
      // A provider-side denial arrives as ?error=access_denied, not as a code.
      const providerError = typeof req.query.error === 'string' ? req.query.error : null;
      if (providerError) {
        res
          .status(400)
          .type('html')
          .send(
            page(
              'Connection cancelled',
              `<p>The provider reported <code>${escapeHtml(providerError)}</code>. Nothing was saved.</p>`,
            ),
          );
        return;
      }

      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      if (!code || !state) {
        res
          .status(400)
          .type('html')
          .send(
            page('Invalid callback', '<p>Missing <code>code</code> or <code>state</code>.</p>'),
          );
        return;
      }

      try {
        const r = await flow.complete({ code, state });
        res.type('html').send(
          page(
            'Account connected',
            `<p><strong>${escapeHtml(r.provider)}</strong> is now connected as
             <code>${escapeHtml(r.alias)}</code>${
               r.accountEmail ? ` (${escapeHtml(r.accountEmail)})` : ''
             }.</p>
             <p>You can close this tab and use it by name, e.g.
             <code>account: "${escapeHtml(r.alias)}"</code>.</p>`,
          ),
        );
      } catch (err) {
        respondError(res, err);
      }
    })();
  });

  return router;
}

function respondError(res: Response, err: unknown): void {
  if (err instanceof UnauthenticatedError) {
    res
      .status(401)
      .type('html')
      .send(page('Not signed in', '<p>Roster could not identify you.</p>'));
    return;
  }
  const message = err instanceof Error ? err.message : 'Unexpected error';
  // Redact defensively: an upstream error body could carry token-shaped text,
  // and this page is rendered in a browser the user may screenshot or share.
  res
    .status(400)
    .type('html')
    .send(page('Could not connect', `<p>${escapeHtml(redactSecrets(message))}</p>`));
}

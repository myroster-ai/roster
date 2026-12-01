/**
 * Browser-facing connect endpoints.
 *
 *   GET  /connect?t=<ticket>                -> a page naming whose Roster, which
 *                                              provider and which alias
 *   POST /connect   (t=<ticket>)            -> 303 to the provider's consent page
 *   GET  /connect/:provider?alias=business  -> 302 there, for an AUTHENTICATED caller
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

import { createHash } from 'node:crypto';
import express, { Router, type Request, type Response } from 'express';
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

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;color:#18181b}
code{background:#f4f4f5;padding:.15rem .35rem;border-radius:.25rem}
button{font:inherit;font-weight:600;margin-top:.5rem;padding:.55rem 1.1rem;border:0;border-radius:.4rem;background:#18181b;color:#fff;cursor:pointer}
button.secondary{background:#e4e4e7;color:#18181b;margin-left:.5rem}
.note{color:#52525b;font-size:.9rem}
.error{color:#b91c1c}
table{border-collapse:collapse;width:100%;margin:1rem 0}
th,td{text-align:left;vertical-align:top;padding:.35rem .5rem;border-top:1px solid #e4e4e7}
th{width:30%;font-weight:600}
td{white-space:pre-wrap;word-break:break-word}
label{display:block;margin-top:.75rem}
input[type=password]{font:inherit;width:100%;box-sizing:border-box;padding:.45rem;margin-top:.25rem;border:1px solid #a1a1aa;border-radius:.4rem}`;
const STYLE_HASH = createHash('sha256').update(STYLE).digest('base64');

/**
 * Send one of these pages, with the same headers the sign-in page has.
 *
 * No scripts, no framing by another site (the confirm page is one click from a
 * consent screen, which is what clickjacking wants), no caching and no
 * referrer (the URLs carry tickets and codes). `formTo` is set on a page with
 * a form: '' lets it post here only, and a source (an origin, or `https:`)
 * lets the redirects after it lead there too (browsers apply `form-action` to
 * every redirect as well).
 * Also used by the approval page (approval-routes.ts).
 */
export function send(
  res: Response,
  status: number,
  title: string,
  body: string,
  formTo?: string,
): void {
  res
    .status(status)
    .set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': [
        "default-src 'none'",
        `style-src 'sha256-${STYLE_HASH}'`,
        formTo === undefined
          ? "form-action 'none'"
          : `form-action 'self'${formTo ? ` ${formTo}` : ''}`,
        "frame-ancestors 'none'",
        "base-uri 'none'",
      ].join('; '),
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

/** One answer for a missing, unknown, expired or used ticket. */
function linkExpired(res: Response): void {
  // The distinctions are only useful to someone probing tickets.
  send(
    res,
    400,
    'Link expired',
    `<p>This connection link is no longer valid — they are single-use and
     short-lived. Ask for a new one and open it straight away.</p>`,
  );
}

/**
 * True when a POST came from one of our own pages, or from no browser at all.
 *
 * Without this, another site could post a ticket here from a hidden form and
 * skip the confirm page, which is the one place the person sees whose Roster
 * they are adding an account to. Browsers send `Origin` on every POST and
 * `Sec-Fetch-Site` on most; a request with neither is not a browser, and a
 * client that is not a browser has no person to trick.
 *
 * `Origin: null` is what our OWN pages produce: they send
 * `Referrer-Policy: no-referrer`, and under the Fetch standard a form POST
 * from such a page carries `null` instead of the origin (seen live: every
 * Approve click was refused). A hostile page can also produce `null`, from a
 * sandboxed frame, but its `Sec-Fetch-Site` then says `cross-site`. So `null`
 * passes only with `Sec-Fetch-Site: same-origin`, and never without it.
 */
export function postedFromHere(req: Request, origin: string): boolean {
  const from = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if (from === 'null') return site === 'same-origin';
  if (from !== undefined) return from === origin;
  return site === undefined || site === 'same-origin';
}

export function createConnectRouter(flow: ConnectFlow, resolver: OwnerResolver): Router {
  const router = Router();

  /**
   * The browser entry point, half one: say what the link will do.
   *
   * Unauthenticated BY DESIGN, and the reason is worth stating because "exempt
   * the route from auth" is otherwise exactly the wrong instinct here. These
   * routes do not decide anything. The owner was fixed when the ticket was
   * minted, inside an authenticated tool call, and is recorded server-side
   * against the `state` in the consent URL. A visitor who presents a ticket
   * cannot influence whose account this becomes.
   *
   * What a visitor CAN do is approve with their own provider account, so this
   * page names whose Roster it joins before anything happens. It only reads
   * the ticket: link previews fetch a pasted link with GET, and must not spend
   * it.
   *
   * Mounted at `/connect` rather than `/connect/<something>` so it can never
   * shadow `/connect/:provider` for a connector whose id collides.
   */
  router.get('/connect', (req: Request, res: Response) => {
    const ticket = typeof req.query.t === 'string' ? req.query.t : '';
    const view = ticket ? flow.previewTicket(ticket) : undefined;
    if (!view) {
      linkExpired(res);
      return;
    }
    const person = resolver.nameFor?.(view.ownerId);
    const whose = person ? `the Roster of <strong>${escapeHtml(person)}</strong>` : 'this Roster';
    send(
      res,
      200,
      `Connect ${view.providerName}`,
      `<p>This adds a <strong>${escapeHtml(view.providerName)}</strong> account to ${whose},
       under the name <code>${escapeHtml(view.alias)}</code>.</p>
       <form method="post" action="/connect">
         <input type="hidden" name="t" value="${escapeHtml(ticket)}">
         <button type="submit">Continue to ${escapeHtml(view.providerName)}</button>
       </form>
       <p class="note">Continue only if ${person ? `you are ${escapeHtml(person)} and ` : ''}you
       asked for this link yourself, a moment ago. If someone sent it to you, close this tab:
       the account you approve would be theirs to use.</p>`,
      // Any https address, not only the provider's own origin: browsers apply
      // `form-action` to every redirect after the form, and some providers'
      // authorize endpoints hand on to another host (Notion's to
      // api.notion.com, Craft's to docs.craft.do). Naming only the first one
      // blocked that hop without a word, after the ticket was already spent.
      // The page runs no scripts and its one form is ours, so this costs nothing.
      'https:',
    );
  });

  /**
   * Half two: the Continue button. Spends the ticket and sends the browser to
   * the provider's consent page.
   */
  router.post(
    '/connect',
    express.urlencoded({ extended: false, limit: '1kb' }),
    (req: Request, res: Response) => {
      if (!postedFromHere(req, flow.publicOrigin)) {
        // Refused before the ticket is read, so it stays usable from its page.
        send(
          res,
          403,
          'Open the link again',
          '<p>This connection has to be continued from its own page. Open the link again.</p>',
        );
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const ticket = typeof body.t === 'string' ? body.t : '';
      const authorizeUrl = ticket ? flow.redeemTicket(ticket) : undefined;
      if (!authorizeUrl) {
        linkExpired(res);
        return;
      }
      // The Location carries the OAuth `state`. Nothing in front of us should
      // keep a copy of it. 303, so the browser follows with a GET.
      res.set('Cache-Control', 'no-store').redirect(303, authorizeUrl);
    },
  );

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
        send(
          res,
          400,
          'Connection cancelled',
          `<p>The provider reported <code>${escapeHtml(providerError)}</code>. Nothing was saved.</p>`,
        );
        return;
      }

      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      if (!code || !state) {
        send(
          res,
          400,
          'Invalid callback',
          '<p>Missing <code>code</code> or <code>state</code>.</p>',
        );
        return;
      }

      try {
        const r = await flow.complete({ code, state });
        const person = resolver.nameFor?.(r.ownerId);
        send(
          res,
          200,
          'Account connected',
          `<p><strong>${escapeHtml(r.provider)}</strong> is now connected${
            person ? ` to the Roster of <strong>${escapeHtml(person)}</strong>` : ''
          } as <code>${escapeHtml(r.alias)}</code>${
            r.accountEmail ? ` (${escapeHtml(r.accountEmail)})` : ''
          }.</p>
           <p>You can close this tab and use it by name, e.g.
           <code>account: "${escapeHtml(r.alias)}"</code>.</p>`,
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
    send(res, 401, 'Not signed in', '<p>Roster could not identify you.</p>');
    return;
  }
  const message = err instanceof Error ? err.message : 'Unexpected error';
  // Redact defensively: an upstream error body could carry token-shaped text,
  // and this page is rendered in a browser the user may screenshot or share.
  send(res, 400, 'Could not connect', `<p>${escapeHtml(redactSecrets(message))}</p>`);
}

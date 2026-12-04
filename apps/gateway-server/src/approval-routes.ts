/**
 * The approval page (see write-approvals.ts for what it is and why).
 *
 *   GET  /approve?t=<ticket>   shows the change: account, tool, every argument
 *   POST /approve              approves or declines it, as the person
 *
 * GET only reads the ticket, so a link preview cannot decide anything. POST
 * must come from this page (Origin), and must prove who is deciding: the
 * person's API token typed into the form, or the cookie a browser keeps after
 * that. A model that knows the link has neither.
 */

import express, { Router, type Request, type Response } from 'express';
import { escapeHtml, postedFromHere, send } from './connect-routes.js';
import type { TokenEntry } from './token-auth.js';
import {
  APPROVER_COOKIE,
  APPROVER_DAYS,
  type PendingChangeView,
  type WriteApprovals,
} from './write-approvals.js';
import { withoutInvisible } from './write-gate.js';

/** Longest argument value shown in full. Longer ones are cut, and say so. */
const MAX_VALUE_CHARS = 4000;

function cookieFrom(req: Request): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === APPROVER_COOKIE) return rest.join('=');
  }
  return undefined;
}

function shownValue(value: unknown): string {
  // A list of plain strings (recipients, labels) reads as a list, not as JSON.
  const plainList = Array.isArray(value) && value.every((item) => typeof item === 'string');
  const text = withoutInvisible(
    typeof value === 'string'
      ? value
      : plainList
        ? (value as string[]).join(', ')
        : (JSON.stringify(value, null, 2) ?? String(value)),
  );
  return text.length <= MAX_VALUE_CHARS
    ? text
    : `${text.slice(0, MAX_VALUE_CHARS)}… (${text.length - MAX_VALUE_CHARS} more characters)`;
}

function timeOf(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(11, 16);
}

/** Everything the person decides on, and the form. */
function changePage(
  ticket: string,
  view: PendingChangeView,
  approver: TokenEntry | undefined,
  problem?: string,
): string {
  const { request } = view;
  const account = request.accountEmail
    ? `<code>${escapeHtml(request.alias)}</code> (${escapeHtml(request.accountEmail)})`
    : `<code>${escapeHtml(request.alias)}</code>`;
  const rows = [
    ['Tool', withoutInvisible(request.tool)],
    // Every argument the provider will get. Roster's own `account` was taken
    // out before the request was made; one that is still here is passed on.
    ...Object.entries(request.args).map(([name, value]) => [
      withoutInvisible(name),
      shownValue(value),
    ]),
  ]
    .map(
      ([name, value]) =>
        `<tr><th>${escapeHtml(name ?? '')}</th><td>${escapeHtml(value ?? '')}</td></tr>`,
    )
    .join('');
  const who =
    approver && approver.ownerId === view.ownerId
      ? `<p class="note">Deciding as <strong>${escapeHtml(approver.name)}</strong>, remembered in this browser.</p>`
      : `<label>Your Roster token
           <input type="password" name="token" autocomplete="off" required></label>
         <label><input type="checkbox" name="remember" value="1" checked>
           Remember this browser for ${APPROVER_DAYS} days</label>`;
  return (
    (problem ? `<p class="error" role="alert">${escapeHtml(problem)}</p>` : '') +
    `<p>Roster is about to <strong>${escapeHtml(request.impact ?? 'make a change in')}</strong>
       the ${escapeHtml(request.provider)} account ${account}, in the Roster of
       <strong>${escapeHtml(view.ownerName)}</strong>.</p>
     <table>${rows}</table>
     <form method="post" action="/approve">
       <input type="hidden" name="t" value="${escapeHtml(ticket)}">
       ${who}
       <button type="submit" name="decision" value="approve">Approve</button>
       <button type="submit" name="decision" value="decline" class="secondary">Decline</button>
     </form>
     <p class="note">Approve only if you asked your assistant for this just now. This link
       works once and expires at ${timeOf(view.expiresAt)} UTC.</p>`
  );
}

function linkExpired(res: Response): void {
  send(
    res,
    400,
    'Link expired',
    `<p>This approval link is no longer valid. Links work once and for ten minutes. Nothing
     was changed. Ask your assistant again to get a new one.</p>`,
  );
}

export function createApprovalRouter(approvals: WriteApprovals): Router {
  const router = Router();

  router.get('/approve', async (req: Request, res: Response) => {
    const ticket = typeof req.query.t === 'string' ? req.query.t : '';
    const view = approvals.peek(ticket);
    if (!view) {
      linkExpired(res);
      return;
    }
    const approver = await approvals.approverFromCookie(cookieFrom(req));
    send(res, 200, 'Approve a change', changePage(ticket, view, approver), '');
  });

  router.post(
    '/approve',
    express.urlencoded({ extended: false, limit: '2kb' }),
    async (req: Request, res: Response) => {
      // Another site could otherwise post the form from a hidden frame, with
      // the person's cookie attached.
      if (!postedFromHere(req, approvals.publicOrigin)) {
        send(res, 403, 'Not approved', '<p>This form only works from its own page.</p>');
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const ticket = typeof body.t === 'string' ? body.t : '';
      const view = approvals.peek(ticket);
      if (!view) {
        linkExpired(res);
        return;
      }

      // A typed token wins over the cookie: it is what the person just did.
      const typed = typeof body.token === 'string' ? body.token : '';
      let approver: TokenEntry | undefined;
      if (typed) {
        const checked = approvals.checkToken(typed);
        if (!('entry' in checked)) {
          send(
            res,
            403,
            'Approve a change',
            changePage(ticket, view, undefined, 'That is not a token for this Roster.'),
            '',
          );
          return;
        }
        approver = checked.entry;
      } else {
        approver = await approvals.approverFromCookie(cookieFrom(req));
      }
      if (!approver) {
        send(
          res,
          403,
          'Approve a change',
          changePage(ticket, view, undefined, 'Enter your Roster token to decide.'),
          '',
        );
        return;
      }

      const decision = body.decision === 'decline' ? 'decline' : 'approve';
      const result = await approvals.decide(ticket, approver, decision);

      if (typed && body.remember === '1' && result.kind !== 'not-yours') {
        res.append(
          'Set-Cookie',
          `${APPROVER_COOKIE}=${await approvals.rememberValue(approver)}; Path=/approve; ` +
            `Max-Age=${APPROVER_DAYS * 24 * 60 * 60}; HttpOnly; SameSite=Lax` +
            (approvals.secureCookie ? '; Secure' : ''),
        );
      }

      switch (result.kind) {
        case 'expired':
          linkExpired(res);
          return;
        case 'not-yours':
          send(
            res,
            403,
            'Not your change',
            `<p>This change is waiting in the Roster of <strong>${escapeHtml(result.ownerName)}</strong>,
             and only they can decide it. Nothing was changed.</p>`,
          );
          return;
        case 'declined':
          send(res, 200, 'Declined', '<p>Nothing was changed. You can close this page.</p>');
          return;
        case 'done':
          if (result.outcome.ok) {
            send(
              res,
              200,
              'Done',
              `<p>Roster made the change in <code>${escapeHtml(view.request.alias)}</code>. You
               can close this page and go back to your assistant.</p>`,
            );
          } else {
            send(
              res,
              502,
              'The change failed',
              `<p>Roster sent it, and ${escapeHtml(view.request.provider)} refused:</p>
               <p><code>${escapeHtml(result.outcome.detail.slice(0, 600))}</code></p>`,
            );
          }
      }
    },
  );

  return router;
}

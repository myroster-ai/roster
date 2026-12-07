/**
 * The approval page (see write-approvals.ts for what it is and why).
 *
 *   GET  /approve?t=<ticket>          shows the change: account, tool, every argument
 *   POST /approve                     approves or declines it, as the person
 *   POST /approve/passkey-options     a fresh passkey challenge for one change (JSON)
 *
 * GET only reads the ticket, so a link preview cannot decide anything. POST
 * must come from this page (Origin), and must prove who is deciding.
 *
 * For a person with a passkey (passkeys.ts), only the passkey proves it: the
 * server checks, from the change itself, whether its person has one, and then
 * ignores any token or remembered browser the form carries. For everyone else,
 * it is the person's API token typed into the form, or the cookie a browser
 * keeps after that. A model that knows the link has neither.
 */

import express, { Router, type Request, type Response } from 'express';
import { escapeHtml, postedFromHere, routeGuards, send } from './connect-routes.js';
import { cookieHeader, readCookie } from './cookies.js';
import { PASSKEY_SCRIPT, PASSKEY_STATUS, refFrom } from './passkey-script.js';
import type { ApproverPasskeys } from './passkeys.js';
import type { TokenEntry } from './token-auth.js';
import {
  APPROVER_COOKIE,
  APPROVER_DAYS,
  MAX_FAILED_ATTEMPTS,
  type DecideResult,
  type PendingChangeView,
  type WriteApprovals,
} from './write-approvals.js';
import { withoutInvisible } from './text.js';

/** Longest argument value shown in full. Longer ones are cut, and say so. */
const MAX_VALUE_CHARS = 4000;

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

/** How the person proves it is them: a passkey, or their token (or this browser). */
type Proof = { passkey: true } | { passkey: false; approver: TokenEntry | undefined };

/** Everything the person decides on, and the form. */
function changePage(
  ticket: string,
  view: PendingChangeView,
  proof: Proof,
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
  const approver = proof.passkey ? undefined : proof.approver;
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
     ${proof.passkey ? passkeyForm(ticket) : tokenForm(ticket, who)}
     <p class="note">Approve only if you asked your assistant for this just now. This link
       works once and expires at ${timeOf(view.expiresAt)} UTC.</p>
     ${request.trustable ? trustNote(request.provider, request.alias, proof.passkey) : ''}`
  );
}

/**
 * How to stop approving each change on this account, said where the person is
 * doing it. The prompt has the same hint (write-gate.ts). Shown only where
 * trust would skip the approval: a connector's own write tools.
 */
function trustNote(provider: string, alias: string, passkey: boolean): string {
  return `<p class="note">Approving every change on this account? To let your assistant make
       its changes here without asking, tell it:
       <code>trust ${escapeHtml(provider)} ${escapeHtml(alias)}</code>.
       ${passkey ? 'That asks for your passkey once. ' : ''}You can set it back to ask at any
       time.</p>`;
}

function tokenForm(ticket: string, who: string): string {
  return `<form method="post" action="/approve">
       <input type="hidden" name="t" value="${escapeHtml(ticket)}">
       ${who}
       <button type="submit" name="decision" value="approve">Approve</button>
       <button type="submit" name="decision" value="decline" class="secondary">Decline</button>
     </form>`;
}

/** Both buttons ask for the passkey: this person decides with it or not at all. */
function passkeyForm(ticket: string): string {
  return `<form method="post" action="/approve" data-passkey="approve"
           data-options="/approve/passkey-options" data-ref="${escapeHtml(ticket)}">
       <input type="hidden" name="t" value="${escapeHtml(ticket)}">
       <input type="hidden" name="decision" value="">
       <input type="hidden" name="credential" value="">
       <button type="submit" value="approve">Approve with passkey</button>
       <button type="submit" value="decline" class="secondary">Decline</button>
     </form>
     ${PASSKEY_STATUS}`;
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

/** What the page says once a change was decided. */
function showResult(res: Response, view: PendingChangeView, result: DecideResult): void {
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
}

/**
 * The approval routes.
 *
 * `passkeys` is required whenever passkeys can be stored, so that a person
 * with one is never offered the token form (http.ts checks the wiring). Absent,
 * nobody here has a passkey.
 */
export function createApprovalRouter(
  approvals: WriteApprovals,
  passkeys?: ApproverPasskeys,
  report?: (line: string) => void,
): Router {
  const router = Router();
  const { page, json } = routeGuards(report);
  /**
   * Asked of the change, never of the browser: was it sent here to wait for
   * a passkey, or does its person approve with one now?
   */
  const needsPasskey = async (view: PendingChangeView): Promise<boolean> =>
    view.passkeyOnly || (passkeys ? passkeys.required(view.ownerId) : false);
  /**
   * The passkey this change needs cannot be asked for: none is registered any
   * more, or this Roster cannot check passkeys. Nothing else decides it.
   */
  const noPasskey = (res: Response): void =>
    send(
      res,
      409,
      'Needs a passkey',
      `<p>This change can only be approved with a passkey, and there is none to ask for now.
       Nothing was changed. Ask your assistant again.</p>`,
    );

  router.get(
    '/approve',
    page(async (req: Request, res: Response) => {
      const ticket = typeof req.query.t === 'string' ? req.query.t : '';
      const view = approvals.peek(ticket);
      if (!view) {
        linkExpired(res);
        return;
      }
      if (await needsPasskey(view)) {
        if (!passkeys || !(await passkeys.required(view.ownerId))) {
          noPasskey(res);
          return;
        }
        send(
          res,
          200,
          'Approve a change',
          changePage(ticket, view, { passkey: true }),
          '',
          PASSKEY_SCRIPT,
        );
        return;
      }
      const approver = await approvals.approverFromCookie(readCookie(req, APPROVER_COOKIE));
      send(
        res,
        200,
        'Approve a change',
        changePage(ticket, view, { passkey: false, approver }),
        '',
      );
    }),
  );

  router.post(
    '/approve/passkey-options',
    json(async (req: Request, res: Response) => {
      if (!passkeys || !postedFromHere(req, approvals.publicOrigin)) {
        res.status(403).json({ error: 'Only from its own page.' });
        return;
      }
      const ticket = refFrom(req);
      const view = approvals.peek(ticket);
      const options = view && (await passkeys.approvalOptions(view.ownerId, ticket));
      if (!options) {
        res.status(400).json({ error: 'This link is no longer valid.' });
        return;
      }
      res.set('Cache-Control', 'no-store').json(options);
    }),
  );

  router.post(
    '/approve',
    // A passkey's answer is a few kilobytes at most.
    express.urlencoded({ extended: false, limit: '20kb' }),
    page(async (req: Request, res: Response) => {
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
      // Named, never assumed: a decision that is missing or anything else is
      // not taken as an approval.
      const decision = body.decision;
      if (decision !== 'approve' && decision !== 'decline') {
        send(res, 400, 'Not decided', '<p>Choose Approve or Decline. Nothing was changed.</p>');
        return;
      }

      /**
       * Not decided: show the form again with what went wrong. An attempt
       * that sent a token or a passkey answer counts, and too many drop the
       * change (write-approvals.ts); sending neither does not count. A change
       * that is gone meanwhile (a reload after it was decided) says so.
       */
      const failed = (proof: Proof, problem: string, counts: boolean): void => {
        const outcome = counts
          ? approvals.failedAttempt(ticket)
          : approvals.peek(ticket)
            ? 'counted'
            : 'gone';
        if (outcome === 'gone') {
          linkExpired(res);
          return;
        }
        if (outcome === 'dropped') {
          send(
            res,
            403,
            'Too many tries',
            `<p>This change was dropped after ${MAX_FAILED_ATTEMPTS} attempts that did not
             confirm it. Nothing was changed. Ask your assistant again for a new link.</p>`,
          );
          return;
        }
        send(
          res,
          403,
          'Approve a change',
          changePage(ticket, view, proof, problem),
          '',
          proof.passkey ? PASSKEY_SCRIPT : undefined,
        );
      };

      if (await needsPasskey(view)) {
        if (!passkeys || !(await passkeys.required(view.ownerId))) {
          noPasskey(res);
          return;
        }
        // The passkey or nothing. A token or a remembered browser in the same
        // form is not looked at: they are what an assistant could have.
        const credential = typeof body.credential === 'string' ? body.credential : '';
        const owner = approvals.ownerEntry(view.ownerId);
        if (!owner || !(await passkeys.verifyApproval(view.ownerId, ticket, credential))) {
          failed(
            { passkey: true },
            'The passkey did not confirm this. Nothing was changed.',
            credential !== '',
          );
          return;
        }
        showResult(res, view, await approvals.decide(ticket, owner, decision));
        return;
      }

      // A typed token wins over the cookie: it is what the person just did.
      const typed = typeof body.token === 'string' ? body.token : '';
      let approver: TokenEntry | undefined;
      if (typed) {
        const checked = approvals.checkToken(typed);
        if (!('entry' in checked)) {
          failed(
            { passkey: false, approver: undefined },
            'That is not a token for this Roster.',
            true,
          );
          return;
        }
        approver = checked.entry;
      } else {
        approver = await approvals.approverFromCookie(readCookie(req, APPROVER_COOKIE));
      }
      if (!approver) {
        failed(
          { passkey: false, approver: undefined },
          'Enter your Roster token to decide.',
          false,
        );
        return;
      }

      const result = await approvals.decide(ticket, approver, decision);

      if (typed && body.remember === '1' && result.kind !== 'not-yours') {
        res.append(
          'Set-Cookie',
          cookieHeader(APPROVER_COOKIE, await approvals.rememberValue(approver), {
            path: '/approve',
            maxAgeSec: APPROVER_DAYS * 24 * 60 * 60,
            secure: approvals.secureCookie,
          }),
        );
      }
      showResult(res, view, result);
    }),
  );

  return router;
}

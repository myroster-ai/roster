/**
 * Registering, replacing and removing passkeys (see passkeys.ts for what they
 * change and why).
 *
 *   GET  /passkeys/add?e=<link>    the page for an "add" or "replace" link
 *   POST /passkeys/add/options     a fresh challenge for the browser (JSON)
 *   POST /passkeys/add             the new passkey, checked and kept (and, for
 *                                  a "replace" link, the others removed)
 *   GET  /passkeys/off?r=<link>    which passkeys an "off" link would remove
 *   POST /passkeys/off             removes them, ending passkey approval
 *
 * The links are the operator's (`roster passkey <name>`, `--reset`, `--off`);
 * without a genuine, current one nothing here does anything. Every POST must
 * come from its own page.
 *
 * The script these pages run is in passkey-script.ts, shared with the approval
 * page.
 */

import express, { Router, type Request, type Response } from 'express';
import type { StoredPasskey } from '@roster/db';
import { escapeHtml, postedFromHere, routeGuards, send } from './connect-routes.js';
import { PASSKEY_SCRIPT, PASSKEY_STATUS, refFrom } from './passkey-script.js';
import {
  LINK_PAGE,
  MAX_LABEL_CHARS,
  type ApproverPasskeys,
  type LinkKind,
  type OperatorLink,
} from './passkeys.js';

/** The kinds of link the add page takes. */
const REGISTERING: readonly LinkKind[] = ['add', 'replace'];

/** A query or form value as text; anything else (a list, a nested object) is empty. */
function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function linkExpired(res: Response): void {
  send(
    res,
    400,
    'Link expired',
    `<p>This passkey link is no longer valid. Links work once and for fifteen minutes.
     Ask whoever runs this Roster for a new one.</p>`,
  );
}

/** What the add page shows besides its form: who has what already. */
interface AddContext {
  existing: StoredPasskey[];
  /** "provider alias" of each account the person set to trusted. */
  trusted: string[];
}

const day = (d: Date | null): string => (d ? d.toISOString().slice(0, 10) : 'never');

function list(passkeys: StoredPasskey[]): string {
  return passkeys
    .map((p) => `<strong>${escapeHtml(p.label)}</strong> (added ${day(p.createdAt)})`)
    .join(', ');
}

function addPage(link: string, op: OperatorLink, context: AddContext, problem?: string): string {
  const name = escapeHtml(op.entry.name);
  const lead =
    op.kind === 'replace'
      ? `<p>This replaces the passkeys of the Roster of <strong>${name}</strong> with the one
         you create now.${
           context.existing.length > 0
             ? ` These stop working once it is created: ${list(context.existing)}.`
             : ''
         }</p>`
      : `<p>This adds a passkey to the Roster of <strong>${name}</strong>.</p>${
          context.existing.length > 0
            ? `<p>Already registered: ${list(context.existing)}. If you do not recognise one,
               ask whoever runs Roster to replace your passkeys.</p>`
            : ''
        }`;
  const trusted =
    context.trusted.length === 0
      ? `<p>None of your accounts is trusted, so every change will ask for the passkey.</p>`
      : `<p>Accounts set to trusted still make their own changes without asking:
         ${context.trusted.map((a) => `<code>${escapeHtml(a)}</code>`).join(', ')}. To have one
         ask again, set it back to ask once the passkey is added; that asks for the passkey.</p>`;
  return (
    (problem ? `<p class="error" role="alert">${escapeHtml(problem)}</p>` : '') +
    `${lead}
     <p>Every change you would approve, from any assistant, is approved on Roster's approval
       page with your passkey. Your Roster token and your assistant's prompt do not approve
       changes, so an assistant that can read your token still cannot approve its own.</p>
     ${trusted}
     <form method="post" action="${LINK_PAGE.add.path}" data-passkey="register"
           data-options="/passkeys/add/options" data-ref="${escapeHtml(link)}">
       <input type="hidden" name="${LINK_PAGE.add.param}" value="${escapeHtml(link)}">
       <input type="hidden" name="credential" value="">
       <label>A name for it, so you can tell your passkeys apart
         <input type="text" name="label" maxlength="${MAX_LABEL_CHARS}" placeholder="MacBook"
                autocomplete="off"></label>
       <button type="submit">Create passkey</button>
     </form>
     ${PASSKEY_STATUS}
     <p class="note">Only open this link yourself, never through an assistant.</p>`
  );
}

/**
 * What an "off" link would remove, and the button that removes it. No passkey
 * is asked for: the link is the operator's, and it works once.
 */
function offPage(link: string, op: OperatorLink, passkeys: StoredPasskey[]): string {
  const name = escapeHtml(op.entry.name);
  if (passkeys.length === 0) {
    return `<p>The Roster of <strong>${name}</strong> has no passkeys. Nothing to do.</p>`;
  }
  const rows = passkeys
    .map(
      (p) =>
        `<tr><td>${escapeHtml(p.label)}</td><td>added ${day(p.createdAt)}</td>` +
        `<td>last used ${day(p.lastUsedAt)}</td></tr>`,
    )
    .join('');
  return `<p>This turns passkey approval off for <strong>${name}</strong> and removes every
       passkey of theirs:</p>
     <table>${rows}</table>
     <p>After that, their changes are approved in their assistant's prompt, or with their Roster
       token, which an assistant that can read the token can do too. To replace a lost passkey
       instead, use <code>roster passkey ${name} --reset</code>: it keeps passkey approval on.
       Changes already waiting for a passkey still need one.</p>
     <form method="post" action="${LINK_PAGE.off.path}">
       <input type="hidden" name="${LINK_PAGE.off.param}" value="${escapeHtml(link)}">
       <button type="submit">Turn it off</button>
     </form>`;
}

export function createPasskeyRouter(
  passkeys: ApproverPasskeys,
  report?: (line: string) => void,
  /** The person's trusted accounts, as "provider alias", for the add page. */
  trustedAccounts: (ownerId: string) => Promise<string[]> = async () => [],
): Router {
  const router = Router();
  const { page, json } = routeGuards(report);
  const addContext = async (op: OperatorLink): Promise<AddContext> => ({
    existing: await passkeys.passkeysOf(op),
    trusted: await trustedAccounts(op.entry.ownerId),
  });
  const showAdd = async (
    res: Response,
    status: number,
    link: string,
    op: OperatorLink,
    problem?: string,
  ): Promise<void> => {
    const title = op.kind === 'replace' ? 'Replace your passkeys' : 'Add a passkey';
    send(res, status, title, addPage(link, op, await addContext(op), problem), '', PASSKEY_SCRIPT);
  };

  router.get(
    LINK_PAGE.add.path,
    page(async (req: Request, res: Response) => {
      const link = textOf(req.query[LINK_PAGE.add.param]);
      const op = await passkeys.readLink(REGISTERING, link);
      if (!op) {
        linkExpired(res);
        return;
      }
      await showAdd(res, 200, link, op);
    }),
  );

  router.post(
    '/passkeys/add/options',
    json(async (req: Request, res: Response) => {
      if (!postedFromHere(req, passkeys.publicOrigin)) {
        res.status(403).json({ error: 'Only from its own page.' });
        return;
      }
      const op = await passkeys.readLink(REGISTERING, refFrom(req));
      if (!op) {
        res.status(400).json({ error: 'This link is no longer valid.' });
        return;
      }
      res.set('Cache-Control', 'no-store').json(await passkeys.registrationOptions(op));
    }),
  );

  router.post(
    LINK_PAGE.add.path,
    express.urlencoded({ extended: false, limit: '20kb' }),
    page(async (req: Request, res: Response) => {
      if (!postedFromHere(req, passkeys.publicOrigin)) {
        send(res, 403, 'Not added', '<p>This form only works from its own page.</p>');
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const link = textOf(body[LINK_PAGE.add.param]);
      const op = await passkeys.readLink(REGISTERING, link);
      if (!op) {
        linkExpired(res);
        return;
      }
      const result = await passkeys.register(op, textOf(body.credential), textOf(body.label));
      if (!result.ok) {
        await showAdd(res, 400, link, op, `${result.reason} Nothing was changed.`);
        return;
      }
      send(
        res,
        200,
        op.kind === 'replace' ? 'Passkeys replaced' : 'Passkey added',
        `<p>The passkey <strong>${escapeHtml(result.label)}</strong> now approves changes in the
           Roster of <strong>${escapeHtml(op.entry.name)}</strong>${
             op.kind === 'replace' ? ', in place of the ones it had before' : ''
           }.</p>
         <p>When your assistant asks for a change, it gives you a link to Roster's approval page,
           and the page asks for this passkey. You can close this page.</p>
         <p class="note">For an account your agents make many changes in, approving each one
           can be a lot. Tell your assistant to trust it (<code>trust linear work</code>, for
           example): its own changes then go through without asking, and setting that asks for
           this passkey once.</p>`,
      );
    }),
  );

  router.get(
    LINK_PAGE.off.path,
    page(async (req: Request, res: Response) => {
      const link = textOf(req.query[LINK_PAGE.off.param]);
      const op = await passkeys.readLink(['off'], link);
      if (!op) {
        linkExpired(res);
        return;
      }
      send(
        res,
        200,
        'Turn passkey approval off',
        offPage(link, op, await passkeys.passkeysOf(op)),
        '',
      );
    }),
  );

  router.post(
    LINK_PAGE.off.path,
    express.urlencoded({ extended: false, limit: '4kb' }),
    page(async (req: Request, res: Response) => {
      if (!postedFromHere(req, passkeys.publicOrigin)) {
        send(res, 403, 'Not removed', '<p>This form only works from its own page.</p>');
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const op = await passkeys.readLink(['off'], textOf(body[LINK_PAGE.off.param]));
      if (!op) {
        linkExpired(res);
        return;
      }
      const result = await passkeys.turnOff(op);
      if (!result.ok) {
        send(res, 400, 'Not removed', `<p>${escapeHtml(result.reason)}</p>`);
        return;
      }
      const { removed } = result;
      send(
        res,
        200,
        'Passkey approval is off',
        removed === 0
          ? '<p>There were no passkeys to remove. Nothing was changed.</p>'
          : `<p>Removed ${removed === 1 ? 'one passkey' : `${removed} passkeys`} from the Roster
             of <strong>${escapeHtml(op.entry.name)}</strong>. Their changes are approved in their
             assistant's prompt, or with their Roster token, from now on.</p>`,
      );
    }),
  );

  return router;
}

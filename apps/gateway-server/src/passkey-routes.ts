/**
 * Registering and removing passkeys (see passkeys.ts for what they change and why).
 *
 *   GET  /passkeys/add?e=<link>     the page, for the person the link names
 *   POST /passkeys/add/options      a fresh challenge for the browser (JSON)
 *   POST /passkeys/add              the new passkey, checked and kept
 *   GET  /passkeys/reset?r=<link>   which passkeys a reset link would remove
 *   POST /passkeys/reset            removes them
 *
 * The links are the operator's (`roster passkey <name>`, with `--reset` for the
 * second kind); without a genuine, current one nothing here does anything.
 * Every POST must come from its own page.
 *
 * Also home to the one script the passkey pages run, shared with the approval
 * page: a browser asks for a passkey only from JavaScript.
 */

import express, { Router, type Request, type Response } from 'express';
import type { StoredPasskey } from '@roster/db';
import {
  escapeHtml,
  failedJson,
  failedPage,
  guarded,
  postedFromHere,
  send,
} from './connect-routes.js';
import {
  LINK_PARAM,
  MAX_LABEL_CHARS,
  type ApproverPasskeys,
  type OperatorLink,
} from './passkeys.js';

/**
 * Ask the browser for a passkey, then post the form with its answer.
 *
 * Runs on a page with a `form[data-passkey]`: "register" creates a passkey,
 * "approve" uses one. It fetches the options (with a fresh challenge) from
 * `data-options`, sending `data-ref` (the link or the ticket), hands them to
 * the browser, and puts the browser's JSON answer in the form's `credential`
 * field. The server checks everything; nothing here is trusted. Written
 * without a build step or a library, and allowed by its hash (see `send`).
 */
export const PASSKEY_SCRIPT = `(() => {
  const form = document.querySelector('form[data-passkey]');
  if (!form) return;
  const status = document.getElementById('passkey-status');
  const say = (text) => { if (status) status.textContent = text; };
  const bytes = (s) => {
    const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
    const u = new Uint8Array(b.length);
    for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
    return u.buffer;
  };
  const text = (buf) => {
    const u = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
    return btoa(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  };
  const ids = (list) => (list || []).map((c) => ({ ...c, id: bytes(c.id) }));
  // Which button: from its own click, which every browser fires before the
  // submit (Enter included). SubmitEvent.submitter is missing in older Safari.
  let chosen = '';
  for (const button of form.querySelectorAll('button[type=submit]')) {
    button.addEventListener('click', () => { chosen = button.value; });
  }
  let busy = false;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    const decision = form.querySelector('input[name=decision]');
    if (decision) decision.value = chosen;
    say('Waiting for your passkey…');
    try {
      const res = await fetch(form.dataset.options, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ref: form.dataset.ref }),
        credentials: 'same-origin',
      });
      if (!res.ok) throw new Error('This page has expired. Nothing was changed.');
      const o = await res.json();
      let answer;
      if (form.dataset.passkey === 'register') {
        const c = await navigator.credentials.create({ publicKey: {
          ...o, challenge: bytes(o.challenge), user: { ...o.user, id: bytes(o.user.id) },
          excludeCredentials: ids(o.excludeCredentials) } });
        const r = c.response;
        answer = { id: c.id, rawId: text(c.rawId), type: c.type,
          authenticatorAttachment: c.authenticatorAttachment,
          clientExtensionResults: c.getClientExtensionResults(),
          response: { clientDataJSON: text(r.clientDataJSON),
            attestationObject: text(r.attestationObject),
            transports: r.getTransports ? r.getTransports() : [] } };
      } else {
        const c = await navigator.credentials.get({ publicKey: {
          ...o, challenge: bytes(o.challenge), allowCredentials: ids(o.allowCredentials) } });
        const r = c.response;
        answer = { id: c.id, rawId: text(c.rawId), type: c.type,
          authenticatorAttachment: c.authenticatorAttachment,
          clientExtensionResults: c.getClientExtensionResults(),
          response: { clientDataJSON: text(r.clientDataJSON),
            authenticatorData: text(r.authenticatorData), signature: text(r.signature),
            userHandle: r.userHandle ? text(r.userHandle) : undefined } };
      }
      form.querySelector('input[name=credential]').value = JSON.stringify(answer);
      say('Checking…');
      form.submit();
    } catch (err) {
      busy = false;
      say(err && err.name === 'NotAllowedError'
        ? 'The passkey was cancelled or timed out. Nothing was changed.'
        : (err && err.message) || 'The passkey did not work. Nothing was changed.');
    }
  });
})();`;

/** Said under every passkey form: without JavaScript the button does nothing. */
export const PASSKEY_STATUS = `<p id="passkey-status" class="note" role="status"></p>
  <noscript><p class="error">A passkey needs JavaScript. Turn it on for this page.</p></noscript>`;

/** A query or form value as text; anything else (a list, a nested object) is empty. */
function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** The JSON body the script sends for options: `{ ref }`. */
export function refFrom(req: Request): string {
  const body = (req.body ?? {}) as Record<string, unknown>;
  return typeof body.ref === 'string' ? body.ref : '';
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

function addPage(
  link: string,
  enrollment: OperatorLink,
  context: AddContext,
  problem?: string,
): string {
  const existing =
    context.existing.length === 0
      ? ''
      : `<p>Already registered: ${context.existing
          .map((p) => `<strong>${escapeHtml(p.label)}</strong> (added ${day(p.createdAt)})`)
          .join(', ')}. If you do not recognise one, ask whoever runs Roster to reset them.</p>`;
  const trusted =
    context.trusted.length === 0
      ? `<p>None of your accounts is trusted, so every change will ask for the passkey.</p>`
      : `<p>Accounts set to trusted still make their own changes without asking:
         ${context.trusted.map((a) => `<code>${escapeHtml(a)}</code>`).join(', ')}. To have one
         ask again, set it back to ask once the passkey is added; that asks for the passkey.</p>`;
  return (
    (problem ? `<p class="error" role="alert">${escapeHtml(problem)}</p>` : '') +
    `<p>This adds a passkey to the Roster of <strong>${escapeHtml(enrollment.entry.name)}</strong>.</p>
     <p>From then on, every change you would approve, from any assistant, is approved on
       Roster's approval page with this passkey. Your Roster token and your assistant's prompt
       no longer approve changes, so an assistant that can read your token still cannot
       approve its own.</p>
     ${trusted}
     ${existing}
     <form method="post" action="/passkeys/add" data-passkey="register"
           data-options="/passkeys/add/options" data-ref="${escapeHtml(link)}">
       <input type="hidden" name="${LINK_PARAM.add}" value="${escapeHtml(link)}">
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

export function createPasskeyRouter(
  passkeys: ApproverPasskeys,
  report?: (line: string) => void,
  /** The person's trusted accounts, as "provider alias", for the add page. */
  trustedAccounts: (ownerId: string) => Promise<string[]> = async () => [],
): Router {
  const router = Router();
  const addContext = async (link: OperatorLink): Promise<AddContext> => ({
    existing: await passkeys.passkeysOf(link),
    trusted: await trustedAccounts(link.entry.ownerId),
  });
  const page = (handler: (req: Request, res: Response) => Promise<void>) =>
    guarded(handler, failedPage, report);
  const json = (handler: (req: Request, res: Response) => Promise<void>) =>
    guarded(handler, failedJson, report);

  router.get(
    '/passkeys/add',
    page(async (req: Request, res: Response) => {
      const link = textOf(req.query[LINK_PARAM.add]);
      const enrollment = await passkeys.readLink('add', link);
      if (!enrollment) {
        linkExpired(res);
        return;
      }
      send(
        res,
        200,
        'Add a passkey',
        addPage(link, enrollment, await addContext(enrollment)),
        '',
        PASSKEY_SCRIPT,
      );
    }),
  );

  router.post(
    '/passkeys/add/options',
    json(async (req: Request, res: Response) => {
      if (!postedFromHere(req, passkeys.publicOrigin)) {
        res.status(403).json({ error: 'Only from its own page.' });
        return;
      }
      const enrollment = await passkeys.readLink('add', refFrom(req));
      if (!enrollment) {
        res.status(400).json({ error: 'This link is no longer valid.' });
        return;
      }
      res.set('Cache-Control', 'no-store').json(await passkeys.registrationOptions(enrollment));
    }),
  );

  router.post(
    '/passkeys/add',
    express.urlencoded({ extended: false, limit: '20kb' }),
    page(async (req: Request, res: Response) => {
      if (!postedFromHere(req, passkeys.publicOrigin)) {
        send(res, 403, 'Not added', '<p>This form only works from its own page.</p>');
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const link = textOf(body[LINK_PARAM.add]);
      const enrollment = await passkeys.readLink('add', link);
      if (!enrollment) {
        linkExpired(res);
        return;
      }
      const result = await passkeys.register(
        enrollment,
        typeof body.credential === 'string' ? body.credential : '',
        typeof body.label === 'string' ? body.label : '',
      );
      if (!result.ok) {
        send(
          res,
          400,
          'Add a passkey',
          addPage(
            link,
            enrollment,
            await addContext(enrollment),
            `${result.reason} Nothing was added.`,
          ),
          '',
          PASSKEY_SCRIPT,
        );
        return;
      }
      send(
        res,
        200,
        'Passkey added',
        `<p>The passkey <strong>${escapeHtml(result.label)}</strong> now approves changes in the
           Roster of <strong>${escapeHtml(enrollment.entry.name)}</strong>.</p>
         <p>When your assistant asks for a change, it gives you a link to Roster's approval page,
           and the page asks for this passkey. You can close this page.</p>`,
      );
    }),
  );

  router.get(
    '/passkeys/reset',
    page(async (req: Request, res: Response) => {
      const link = textOf(req.query[LINK_PARAM.reset]);
      const reset = await passkeys.readLink('reset', link);
      if (!reset) {
        linkExpired(res);
        return;
      }
      send(
        res,
        200,
        'Remove passkeys',
        resetPage(link, reset, await passkeys.passkeysOf(reset)),
        '',
      );
    }),
  );

  router.post(
    '/passkeys/reset',
    express.urlencoded({ extended: false, limit: '4kb' }),
    page(async (req: Request, res: Response) => {
      if (!postedFromHere(req, passkeys.publicOrigin)) {
        send(res, 403, 'Not removed', '<p>This form only works from its own page.</p>');
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const reset = await passkeys.readLink('reset', textOf(body[LINK_PARAM.reset]));
      if (!reset) {
        linkExpired(res);
        return;
      }
      const result = await passkeys.reset(reset);
      if (!result.ok) {
        send(res, 400, 'Not removed', `<p>${escapeHtml(result.reason)}</p>`);
        return;
      }
      const { removed } = result;
      send(
        res,
        200,
        'Passkeys removed',
        removed === 0
          ? '<p>There were no passkeys to remove. Nothing was changed.</p>'
          : `<p>Removed ${removed === 1 ? 'one passkey' : `${removed} passkeys`} from the Roster
             of <strong>${escapeHtml(reset.entry.name)}</strong>. Their changes are approved in
             their assistant's prompt, or with their Roster token, again, until they add a new
             passkey.</p>`,
      );
    }),
  );

  return router;
}

/**
 * What a reset link would remove, and the button that removes it. No passkey
 * is asked for: the link is the operator's, and it works once.
 */
function resetPage(link: string, reset: OperatorLink, passkeys: StoredPasskey[]): string {
  if (passkeys.length === 0) {
    return `<p>The Roster of <strong>${escapeHtml(reset.entry.name)}</strong> has no passkeys
      to remove. Nothing to do.</p>`;
  }
  const rows = passkeys
    .map(
      (p) =>
        `<tr><td>${escapeHtml(p.label)}</td><td>added ${day(p.createdAt)}</td>` +
        `<td>last used ${day(p.lastUsedAt)}</td></tr>`,
    )
    .join('');
  return `<p>This removes every passkey of <strong>${escapeHtml(reset.entry.name)}</strong>:</p>
     <table>${rows}</table>
     <p>After that, their changes are approved in their assistant's prompt, or with their Roster
       token, until they add a new passkey.</p>
     <form method="post" action="/passkeys/reset">
       <input type="hidden" name="${LINK_PARAM.reset}" value="${escapeHtml(link)}">
       <button type="submit">Remove them</button>
     </form>`;
}

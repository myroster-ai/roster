/**
 * The one script the passkey pages run (the add page and, for a person with a
 * passkey, the approval page), and the bits of page it goes with. A browser
 * asks for a passkey only from JavaScript; every other page is script-free.
 */

import type { Request } from 'express';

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

/** The JSON body the script sends for options: `{ ref }`. */
export function refFrom(req: Request): string {
  const body = (req.body ?? {}) as Record<string, unknown>;
  return typeof body.ref === 'string' ? body.ref : '';
}

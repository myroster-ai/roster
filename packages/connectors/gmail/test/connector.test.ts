/**
 * What this connector is allowed to do to somebody's mailbox.
 *
 * Most of these assert an ABSENCE — a scope not requested, a tool not exposed —
 * which is unusual for a test suite and is the point. Every dangerous capability
 * Gmail offers is one line away from being enabled here, and a diff that adds
 * `gmail.modify` to make labelling work would silently also grant the ability to
 * trash mail. These fail when that happens.
 */

import { describe, expect, it } from 'vitest';
import { ConnectorRegistry, upstreamToolName } from '@roster/connector-sdk';
import { gmailConnector } from '../src/index';

/**
 * Read live from the upstream on 2026-08-25, not from documentation. Thirteen on
 * 2026-08-09, twenty-two now — Google added trash, spam and bulk-label tools.
 * Re-probe with `UPSTREAM=https://gmailmcp.googleapis.com/mcp/v1 node
 * scripts/introspect-upstream.mjs`; it needs no token.
 */
const UPSTREAM_TOOLS = [
  'create_draft',
  'list_drafts',
  'get_thread',
  'get_message',
  'search_threads',
  'label_thread',
  'unlabel_thread',
  'apply_sensitive_thread_label',
  'trash_thread',
  'untrash_thread',
  'mark_thread_spam',
  'unmark_thread_spam',
  'list_labels',
  'label_message',
  'update_message_labels',
  'unlabel_message',
  'apply_sensitive_message_label',
  'trash_message',
  'untrash_message',
  'mark_message_spam',
  'unmark_message_spam',
  'create_label',
];

/** The eight Google's own `destructiveHint` marks. */
const DESTRUCTIVE = [
  'unlabel_thread',
  'apply_sensitive_thread_label',
  'trash_thread',
  'mark_thread_spam',
  'unlabel_message',
  'apply_sensitive_message_label',
  'trash_message',
  'mark_message_spam',
];

describe('shape', () => {
  it('registers', () => {
    const r = new ConnectorRegistry();
    expect(() => r.register(gmailConnector)).not.toThrow();
  });

  it('points at the live Gmail MCP endpoint', () => {
    expect(gmailConnector.upstream).toEqual({
      kind: 'http',
      url: 'https://gmailmcp.googleapis.com/mcp/v1',
    });
  });

  it('declares a static client, because Google offers no other option', () => {
    // Google publishes no `registration_endpoint` and no `none` auth method,
    // so a dynamic registration attempt would fail at connect time.
    expect(gmailConnector.clientRegistration).toBe('static');
  });

  it('declares refresh rather than rotating longevity', () => {
    // Google returns the same refresh token each time. Declaring `rotating`
    // would be harmless today and misleading to the next person reading it.
    expect(gmailConnector.tokenLongevity).toBe('refresh');
  });

  it('declares no static revoke url, leaving it to discovery', () => {
    // accounts.google.com advertises oauth2.googleapis.com/revoke. A second
    // hardcoded copy is how the Linear revocation bug happened.
    expect(gmailConnector.revoke).toBeUndefined();
  });
});

describe('scopes — what the user is actually asked to grant', () => {
  const scopes = gmailConnector.scopes ?? [];

  it('NEVER requests full mailbox access', () => {
    // The resource advertises this scope, so discovery-derived scopes would
    // have asked every user for permanent-delete rights to read a thread.
    expect(scopes).not.toContain('https://mail.google.com/');
  });

  it('NEVER requests gmail.modify', () => {
    // Superset of readonly and compose that ALSO permits trashing mail. It is
    // the tempting one: it would make the labelling tools work.
    expect(scopes).not.toContain('https://www.googleapis.com/auth/gmail.modify');
  });

  it('requests openid, without which there is no ID token and no identity', () => {
    // Not in any scopes_supported document — it belongs to the authorization
    // server, not the Gmail resource. Discovery could never have supplied it.
    expect(scopes).toContain('openid');
    expect(scopes).toContain('https://www.googleapis.com/auth/userinfo.email');
  });

  it('asks for the email scope by URL, never by its OIDC short name', () => {
    // Google grants `email` and then echoes `.../auth/userinfo.email` back in
    // the token response. The grant is complete, the strings do not match, and
    // the connect is refused naming a permission the user did in fact approve.
    // Cost one live consent to find (2026-08-15); costs one assertion to keep.
    expect(scopes).not.toContain('email');
  });

  it('requests exactly the two Gmail scopes the exposed tools need', () => {
    const gmailScopes = scopes.filter((s) => s.includes('/auth/gmail'));
    expect(gmailScopes).toEqual([
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.compose',
    ]);
  });
});

describe('authorize parameters — the difference between a working account and a dead one', () => {
  const params = gmailConnector.authorizeParams ?? {};

  it('asks for offline access, or Google issues no refresh token at all', () => {
    // The default is `online`. Without this the account works for one hour and
    // then cannot be renewed.
    expect(params.access_type).toBe('offline');
  });

  it('forces consent, because a refresh token comes only with a fresh grant', () => {
    // Google returns the refresh token on the FIRST authorization only. Roster
    // re-authorizes the same account routinely: a second alias, or a reconnect.
    expect(params.prompt).toContain('consent');
  });

  it('forces the account chooser, which is the whole product', () => {
    // Without it Google reuses the signed-in session, so someone connecting
    // their second mailbox gets their first one back and the connect fails as
    // a duplicate.
    expect(params.prompt).toContain('select_account');
  });
});

describe('identity', () => {
  it('comes from the ID token, since no Gmail tool reports the user', () => {
    expect(gmailConnector.identity?.from).toBe('id_token');
  });

  it('keys the account on sub, never on the email address', () => {
    const identity = gmailConnector.identity;
    if (identity?.from !== 'id_token') throw new Error('expected an id_token identity');

    const id = identity.extract({
      subject: '110169484474386276334',
      email: 'someone@example.com',
      emailVerified: true,
      name: 'Some One',
      claims: {},
    });
    // Google: "A Google Account can have multiple email addresses at different
    // points in time, but the sub value is never changed."
    expect(id.providerAccountId).toBe('110169484474386276334');
    expect(id.accountEmail).toBe('someone@example.com');
  });

  it('still identifies an account whose ID token carries no email', () => {
    const identity = gmailConnector.identity;
    if (identity?.from !== 'id_token') throw new Error('expected an id_token identity');

    const id = identity.extract({
      subject: 'sub-only',
      email: null,
      emailVerified: false,
      name: null,
      claims: {},
    });
    expect(id.providerAccountId).toBe('sub-only');
    expect(id.accountEmail).toBeNull();
  });
});

describe('tools', () => {
  const names = gmailConnector.tools.map((t) => t.name);
  const upstream = gmailConnector.tools.map(upstreamToolName);

  it('exposes read and draft tools only', () => {
    expect(names).toEqual([
      'gmail_search_threads',
      'gmail_get_thread',
      'gmail_get_message',
      'gmail_list_labels',
      'gmail_list_drafts',
      'gmail_create_draft',
    ]);
  });

  it('forwards to tools that EXIST upstream', () => {
    // The Linear connector shipped with `create_issue`, which Linear does not
    // have. Nothing but a live probe caught it.
    for (const name of upstream) expect(UPSTREAM_TOOLS).toContain(name);
  });

  it('exposes NONE of the tools Google flags destructive', () => {
    for (const d of DESTRUCTIVE) expect(upstream).not.toContain(d);
  });

  it('exposes nothing that can send mail', () => {
    // Note `gmail.compose` grants sending; Google offers no draft-only scope.
    // The guarantee that Roster never sends is this list, not the scope.
    expect(upstream.some((t) => t.includes('send'))).toBe(false);
  });

  it('marks creating a draft as a mutation, and nothing else', () => {
    const mutating = gmailConnector.tools.filter((t) => t.mutates).map((t) => t.name);
    expect(mutating).toEqual(['gmail_create_draft']);
  });

  it('gives every tool an object schema and a description', () => {
    for (const t of gmailConnector.tools) {
      expect(t.inputSchema.type, `${t.name} schema`).toBe('object');
      expect(t.description.length, `${t.name} description`).toBeGreaterThan(0);
    }
  });

  it('requires the id on each single-item read', () => {
    const required = (name: string) =>
      (gmailConnector.tools.find((t) => t.name === name)?.inputSchema.required ?? []) as string[];
    expect(required('gmail_get_thread')).toEqual(['threadId']);
    expect(required('gmail_get_message')).toEqual(['messageId']);
  });

  it('takes no `account` parameter — the gateway injects the alias', () => {
    for (const t of gmailConnector.tools) {
      const props = t.inputSchema.properties as Record<string, unknown>;
      expect(Object.keys(props), `${t.name}`).not.toContain('account');
    }
  });
});

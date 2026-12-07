/**
 * Gmail connector — the one Roster exists for.
 *
 * Multiple accounts of the same app under aliases is a nice feature for Linear
 * and the whole product for email: people genuinely have a work inbox and a
 * personal one, and no email client lets an assistant hold both at once without
 * signing out of one.
 *
 * Roster reaches Gmail through Google's regular Gmail API, with the adapter in
 * `adapter.ts`. Google also runs a Gmail MCP server, and this connector used it
 * until 30 Nov 2026, but that server is a Workspace Developer Preview: every
 * Cloud project must be enrolled before a call works, enrolment needs a
 * Workspace address, and the preview terms bar it from public applications. A
 * self-hosted Roster cannot ask that of every operator. The regular API needs
 * only the Gmail API switched on in the operator's own Cloud project.
 *
 * Three things about Google differ from every connector before it, and each one
 * silently breaks the connect rather than failing loudly:
 *
 *  1. NO DYNAMIC REGISTRATION. Google publishes no `registration_endpoint` and
 *     offers no `token_endpoint_auth_method` of `none`, so the client is
 *     hand-made in the Cloud console and its credentials arrive by
 *     configuration (`clientRegistration: 'static'`).
 *
 *  2. THE ADVERTISED SCOPES ARE THE WRONG ONES. See `scopes` below.
 *
 *  3. NO REFRESH TOKEN BY DEFAULT. See `authorizeParams` below.
 *
 * WHAT THIS COSTS AN OPERATOR. Every Gmail scope here is RESTRICTED under
 * Google's API Services User Data Policy. An app used only by its own test
 * users, or an "Internal" app inside one Workspace organisation, needs no
 * verification. Anything wider needs Google's verification and a CASA security
 * assessment. One caveat for test-user apps: while the consent screen is in
 * "Testing", Google expires refresh tokens after seven days, so personal Gmail
 * accounts need reconnecting weekly. Internal apps are not affected.
 */

import { defineConnector } from '@roster/connector-sdk';
import { gmailAdapter } from './adapter';

export {
  MAX_ATTACHMENT_BYTES,
  MAX_BODY_CHARS,
  buildMime,
  createGmailAdapter,
  gmailAdapter,
} from './adapter';

/** Google's scope URLs are long; naming them keeps the list below readable. */
const AUTH = 'https://www.googleapis.com/auth';
const GMAIL = `${AUTH}/gmail`;

/** Shared by the two paging read tools, which take identical arguments. */
const pageProps = {
  pageSize: {
    type: 'number',
    description: 'Maximum results to return. Defaults to 20, maximum 50.',
  },
  pageToken: {
    type: 'string',
    description: 'Token from a previous call, to fetch the next page.',
  },
};

/**
 * How much of each message to return.
 *
 * Exposed rather than fixed because the difference is whether message BODIES
 * leave Google. `METADATA_ONLY` answers "who mailed me about this and when"
 * without moving any content, and a caller that only needs that should be able
 * to say so.
 */
/** A draft's content. gmail_create_draft and gmail_update_draft take the same. */
const draftProps = {
  to: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Primary recipients. Plain addresses only — "Name <ada@example.com>" is NOT accepted.',
  },
  cc: { type: 'array', items: { type: 'string' }, description: 'Cc, plain addresses.' },
  bcc: { type: 'array', items: { type: 'string' }, description: 'Bcc, plain addresses.' },
  subject: { type: 'string', description: 'Subject line.' },
  body: {
    type: 'string',
    description: 'Plain-text body, or the plain-text alternative when htmlBody is given.',
  },
  htmlBody: { type: 'string', description: 'HTML body, used as the rich-text version.' },
};

const messageFormatProp = {
  messageFormat: {
    type: 'string',
    enum: ['MINIMAL', 'FULL_CONTENT', 'METADATA_ONLY'],
    description:
      'MINIMAL: snippet and key headers. FULL_CONTENT (default): adds full body. ' +
      'METADATA_ONLY: headers only, no subject, snippet or body.',
  },
};

export const gmailConnector = defineConnector({
  id: 'gmail',
  displayName: 'Gmail',
  authProviderId: 'gmail',
  upstream: { kind: 'adapter', issuer: 'https://accounts.google.com', adapter: gmailAdapter },
  /**
   * REFRESH, not `rotating`. Google returns the SAME refresh token on every
   * renewal rather than replacing it, so unlike Linear there is no window in
   * which a concurrent refresh can invalidate the token another request is
   * still holding.
   *
   * The single-flight lease still matters, just for a smaller reason: Google
   * caps a client at 100 live refresh tokens per account and expires the oldest
   * silently past that, so a storm of duplicate grants is a real way to lose
   * older sessions.
   *
   * The access token lasts ~1 hour, which is short enough that the refresher
   * being wrong here is noticed in an afternoon rather than overnight — the one
   * mercy compared to Linear's 24-hour tokens.
   */
  tokenLongevity: 'refresh',
  /**
   * Hand-registered: `ROSTER_OAUTH_GMAIL_CLIENT_ID` / `_CLIENT_SECRET`.
   *
   * Not a choice. Google publishes no `registration_endpoint`, so there is no
   * version of RFC 7591 self-registration available here, and its token
   * endpoint advertises only `client_secret_post` and `client_secret_basic` —
   * no `none` — so the client is confidential and must authenticate.
   */
  clientRegistration: 'static',
  /**
   * No static `revoke` URL, because discovery supplies one.
   *
   * `https://accounts.google.com/.well-known/oauth-authorization-server`
   * advertises `revocation_endpoint: https://oauth2.googleapis.com/revoke`
   * (verified live 2026-08-09), and the discovered value wins in
   * `revocationTargetFor`. Hardcoding the same string here would add a second
   * copy free to go stale — which is exactly how Linear ended up posting
   * revocations to a server that had never issued the token.
   */

  /**
   * NARROWER than what Gmail accepts, on purpose.
   *
   * The scopes that reach mail are five, and Roster asks for two of them. The
   * three it declines are the point:
   *
   *   https://mail.google.com/   full access, INCLUDING permanent delete
   *   gmail.modify               read/write everything except permanent delete
   *   gmail.metadata             headers only — narrower, but cannot read a body
   *
   * Taking a wider one would mean asking every user for the ability to
   * irreversibly delete their mail in order to summarise a thread. `readonly`
   * plus `compose` is the smallest pair that supports what this connector
   * actually exposes: read threads and messages, list labels, and write drafts.
   *
   * `openid` and the email scope are here for a different reason. They belong
   * to the authorization server rather than to Gmail, so they appear in no
   * `scopes_supported` document anywhere — and WITHOUT `openid` Google issues
   * no ID token, which is the only way this connector can learn whose account
   * it just connected (see `identity`). Discovery-derived scopes would have
   * produced a grant that works perfectly and cannot be attributed to anyone.
   *
   * THE EMAIL SCOPE IS SPELLED THE LONG WAY, and must stay that way. Google
   * accepts the OIDC short name `email` on the authorize request and then
   * ECHOES BACK `.../auth/userinfo.email` in the token response — it expands
   * `email` and `profile` to their full URLs while leaving `openid` untouched.
   * `assertScopesGranted` compares literally, and rightly so, so requesting the
   * short name produced a grant where every permission was in fact given and
   * the connect was refused with "missing: email". Verified live 2026-08-15
   * against a real consent, which is the only way this surfaces: the flow test's
   * fake provider used to echo whatever it was asked for, so it agreed with the
   * connector and proved nothing.
   *
   * `profile` is deliberately absent. It would supply a `name` claim for a
   * prettier alias label, and a display name is not worth widening a
   * restricted-scope verification submission for.
   *
   * WHAT THIS COSTS. `gmail.readonly` and `gmail.compose` are both RESTRICTED,
   * so this set requires verification plus a CASA assessment before anyone
   * outside the test-user list can connect. `gmail.metadata` alone would avoid
   * neither — it is restricted too. There is no cheaper combination that reads
   * mail.
   *
   * Note `gmail.compose` also grants the ability to SEND, which Roster never
   * exposes as a tool. Google offers no draft-only scope: `gmail.compose` is
   * the narrowest thing that can create one.
   */
  scopes: ['openid', `${AUTH}/userinfo.email`, `${GMAIL}.readonly`, `${GMAIL}.compose`],
  /**
   * Without `access_type=offline` this connector does not work for longer than
   * an hour.
   *
   * Google's documentation is unambiguous: the parameter defaults to `online`,
   * and `offline` is what "instructs the Google authorization server to return
   * a refresh token and an access token the first time that your application
   * exchanges an authorization code for tokens". Omitting it yields a grant
   * that succeeds, stores cleanly, works, and is dead sixty minutes later with
   * nothing to renew it, from a provider that documents the behaviour
   * plainly.
   *
   * `prompt` carries two values, and both are here because Roster is a BROKER
   * rather than an ordinary app:
   *
   *   consent         Google states the refresh token "is only returned on the
   *                   first authorization". Roster re-authorizes the same
   *                   account routinely — a second alias, a re-connect after a
   *                   revoke — and each of those would otherwise return an
   *                   access token with no refresh token and strand the account
   *                   an hour later. Forcing consent forces a refresh token.
   *
   *   select_account  Without it Google silently reuses whichever session the
   *                   browser is already signed into. Someone adding their
   *                   second mailbox would get their first one back, and the
   *                   connect would fail as a duplicate — breaking the exact
   *                   scenario Roster exists for. The account chooser is not a
   *                   nicety here; it is the feature.
   *
   * The cost is that connecting always shows the consent screen. That is the
   * correct trade for a tool holding somebody's mail: reauthorization is rare,
   * and a silent one is worse.
   */
  authorizeParams: { access_type: 'offline', prompt: 'consent select_account' },
  /**
   * Google's two token formats.
   *
   * IDENTICAL, deliberately, to the `google-access` and `google-refresh`
   * built-ins in @roster/redaction — same names, same expressions. Registration
   * of an exactly-matching pattern is a no-op, so declaring them here adds no
   * second overlapping matcher; declaring them under NEW names would, and two
   * patterns covering one token is how a partial match hides behind a complete
   * one in a conformance test.
   *
   * They are declared rather than left implicit because the contract is
   * per-connector coverage: `assertRedactable` refuses a connector that does not
   * state its own token shapes, and a connector silently depending on somebody
   * else's built-in is exactly the arrangement that left Linear's tokens in the
   * clear. If the built-in expression is ever edited, this registration throws
   * at startup instead of diverging quietly — a loud failure, and the right one.
   *
   *   access token  `ya29.` + a base64url tail
   *   refresh token `1//`   + a base64url tail
   *
   * An earlier draft here widened both character classes to include `/` and `+`.
   * That was wrong in the dangerous direction: Google's tokens are base64url, so
   * the extra characters match nothing real, while `/` lets a token match run on
   * into a following URL path and redact it too.
   *
   * HONEST PROVENANCE. Linear's patterns were eventually derived from real
   * decrypted credentials. These come from Google's documented and long-observed
   * shapes, and have NOT been confirmed against a live Roster-issued token,
   * because none exists yet. Re-check the first one that does.
   *
   * The ID token is deliberately NOT matched here. Any expression broad enough
   * to catch `eyJ…` would redact unrelated JWTs out of logs, the built-in `jwt`
   * pattern already covers the shape, and unlike the two above an ID token is
   * never stored — it is verified and discarded inside a single function call.
   */
  secretPatterns: [
    { name: 'google-access', re: /ya29\.[A-Za-z0-9._-]+/g },
    { name: 'google-refresh', re: /1\/\/[A-Za-z0-9._-]{20,}/g },
  ],
  /**
   * From the ID token, because there is nothing to call.
   *
   * The Gmail API's profile call returns an address but no stable id, so `sub`
   * from a verified ID token is the identity to use. It is also the only
   * correct one, since Google states plainly that "a Google Account
   * can have multiple email addresses at different points in time, but the sub
   * value is never changed". Keying on the address would create a second
   * account row the day somebody renames theirs.
   *
   * Everything here has already been checked by the time `extract` runs:
   * signature against Google's published keys, audience bound to our client id,
   * issuer from discovery, expiry, and the nonce from this authorization
   * request.
   */
  identity: {
    from: 'id_token',
    extract: (claims) => ({
      providerAccountId: claims.subject,
      // Label only. `emailVerified` is not gated on here because Google issues
      // `email` for the account being connected either way, and a Workspace
      // address that reads as unverified is still the right thing to show.
      accountEmail: claims.email,
      label: claims.email ?? undefined,
    }),
  },
  /**
   * NINE tools, an ALLOWLIST. Each is implemented in `adapter.ts`, so a Gmail
   * capability exists in Roster only when someone writes it there.
   *
   * What is left out, and why: trashing, spam, labelling and anything else
   * that changes an existing message. Every one of those needs `gmail.modify`
   * or `gmail.labels`, and `gmail.modify` would ALSO grant trashing. Adding a
   * convenience for labelling would hand Roster the ability to destroy mail.
   * Attachments are not created either: a model pushing binary blobs through
   * the gateway is neither wanted nor redactable.
   *
   * Attachments are read only when they are text, because a result reaches the
   * model as text and a binary file would arrive as an unreadable blob.
   *
   * So this is a read-and-draft connector. It cannot send, cannot delete or
   * trash mail, and cannot alter a single existing message. Its drafts it can
   * change and delete, which `gmail.compose` already allows. That is a
   * deliberately small first surface for a product holding somebody's inbox,
   * and it is a far easier thing to justify to a verification reviewer than the
   * alternative.
   */
  tools: [
    {
      name: 'gmail_search_threads',
      upstreamName: 'search_threads',
      description:
        'Search email threads using Gmail query syntax (e.g. "from:amy has:attachment newer_than:7d").',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'Gmail search query. Supports from:, to:, subject:, has:, label:, is:, ' +
              'before:/after:YYYY/MM/DD, newer_than:/older_than:, OR, and - to exclude. ' +
              'Omit to list everything except spam and trash.',
          },
          includeTrash: {
            type: 'boolean',
            description: 'Include threads from Spam and Trash. Defaults to false.',
          },
          view: {
            type: 'string',
            enum: ['THREAD_VIEW_METADATA_ONLY', 'THREAD_VIEW_MINIMAL'],
            description:
              'THREAD_VIEW_MINIMAL (default) includes subject and snippet; ' +
              'THREAD_VIEW_METADATA_ONLY omits them.',
          },
          ...pageProps,
        },
      },
      mutates: false,
    },
    {
      name: 'gmail_get_thread',
      upstreamName: 'get_thread',
      description: 'Get one email thread and its messages.',
      inputSchema: {
        type: 'object',
        properties: {
          threadId: { type: 'string', description: 'Thread id, from gmail_search_threads.' },
          ...messageFormatProp,
        },
        required: ['threadId'],
      },
      mutates: false,
    },
    {
      name: 'gmail_get_message',
      upstreamName: 'get_message',
      description: 'Get one email message by id.',
      inputSchema: {
        type: 'object',
        properties: {
          messageId: { type: 'string', description: 'Message id, from a thread or search result.' },
          ...messageFormatProp,
        },
        required: ['messageId'],
      },
      mutates: false,
    },
    {
      name: 'gmail_list_labels',
      upstreamName: 'list_labels',
      description: 'List the labels in the account, with the ids that label filters need.',
      inputSchema: { type: 'object', properties: {} },
      mutates: false,
    },
    {
      name: 'gmail_list_drafts',
      upstreamName: 'list_drafts',
      description: 'List draft emails in the account.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Gmail search query to filter drafts.' },
          view: {
            type: 'string',
            enum: ['DRAFT_VIEW_METADATA_ONLY', 'DRAFT_VIEW_FULL'],
            description:
              'DRAFT_VIEW_METADATA_ONLY (default) omits subject and body; ' +
              'DRAFT_VIEW_FULL includes them.',
          },
          ...pageProps,
        },
      },
      mutates: false,
    },
    {
      name: 'gmail_create_draft',
      upstreamName: 'create_draft',
      description: 'Create a draft email. Saves to Drafts only — this never sends anything.',
      // Writes to the mailbox, so the write gate confirms it first.
      // Creating a draft is about as gentle as a mutation gets, and it is still
      // a mutation: it puts words under the account owner's name in their own
      // outbox, where the next thing that happens is a human pressing send.
      mutates: true,
      destructive: false,
      inputSchema: {
        type: 'object',
        properties: {
          ...draftProps,
          replyToMessageId: {
            type: 'string',
            description:
              'Message id being replied to. The draft joins its thread, and keeps its ' +
              'subject when none is given.',
          },
        },
      },
    },
    {
      name: 'gmail_update_draft',
      upstreamName: 'update_draft',
      description:
        'Replace the content of a draft: give every recipient and the whole body it should ' +
        'have. It stays in its thread, and keeps its subject when none is given. Never sends.',
      mutates: true,
      // Replaces the draft's recipients and body.
      destructive: true,
      inputSchema: {
        type: 'object',
        properties: {
          draftId: { type: 'string', description: 'Draft id, from gmail_list_drafts.' },
          ...draftProps,
        },
        required: ['draftId'],
      },
    },
    {
      name: 'gmail_delete_draft',
      upstreamName: 'delete_draft',
      description: 'Delete a draft. It does not go to Trash. Sent mail is never touched.',
      mutates: true,
      destructive: true,
      inputSchema: {
        type: 'object',
        properties: {
          draftId: { type: 'string', description: 'Draft id, from gmail_list_drafts.' },
        },
        required: ['draftId'],
      },
    },
    {
      name: 'gmail_get_attachment',
      upstreamName: 'get_attachment',
      description:
        'Read a text attachment (plain text, CSV, JSON, calendar invites and the like) of a ' +
        'message. PDFs, images and other binary files are not returned.',
      inputSchema: {
        type: 'object',
        properties: {
          messageId: { type: 'string', description: 'Message id.' },
          partId: {
            type: 'string',
            description: "The attachment's partId, from gmail_get_message's attachments.",
          },
        },
        required: ['messageId', 'partId'],
      },
      mutates: false,
    },
  ],
});

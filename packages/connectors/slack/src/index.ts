/**
 * Slack connector. Slack's official remote MCP server
 * (`mcp.slack.com/mcp`, GA since Feb 2026) accepts an injected bearer token,
 * so this is the Linear pattern: pure HTTP upstream, no per-account subprocess,
 * and the `adapter` kind stays unused.
 *
 * The surface was read LIVE on 2026-08-25 (11 tools) — and unlike Gmail, Slack
 * refuses an unauthenticated `tools/list`, so re-probing needs a token:
 * `UPSTREAM=https://mcp.slack.com/mcp TOKEN=xoxe.xoxp-… node
 * scripts/introspect-upstream.mjs`. Upstream tool DESCRIPTIONS are per-token
 * (the search tools embed the caller's own user id), which is one more reason
 * Roster ships its own descriptions rather than proxying upstream's.
 *
 * These are USER tokens — Roster acts as the person, never as a bot. The
 * authorization endpoint discovery returns is the user variant
 * (`slack.com/oauth/v2_user/authorize`), and the standard `scope` parameter
 * there requests user scopes.
 *
 * Two gates that are POLICY, not protocol, and both fail after a perfect OAuth:
 *
 *  1. DISTRIBUTION. Slack's MCP server serves internal apps (installed only in
 *     the workspace that created them) and Marketplace-listed apps; "unlisted
 *     apps are prohibited from using MCP". Roster's client is therefore an
 *     internal app that whoever runs Roster creates in their own workspace.
 *  2. THE MCP TOGGLE. The app must be enabled for MCP server access at
 *     api.slack.com/apps/<id>/app-assistant. Without it, every call answers
 *     400 "App is not enabled for Slack MCP server access" — with OAuth having
 *     succeeded, which makes it look like a token problem. It is not.
 */

import { defineConnector } from '@roster/connector-sdk';

/** Shared by everything that pages. Slack caps search pages at 20 results. */
const pagingProps = {
  limit: { type: 'number', description: 'Max results to return (Slack caps search at 20).' },
  cursor: {
    type: 'string',
    description: 'Cursor from a previous call, to fetch the next page.',
  },
};

/**
 * Levels of detail the upstream supports. `concise` exists because `detailed`
 * (the default) includes reactions, thread info and context messages — real
 * token weight when the caller only wants "who said what".
 */
const responseFormatProp = {
  response_format: {
    type: 'string',
    enum: ['detailed', 'concise'],
    description: 'detailed (default) includes reactions and thread info; concise is smaller.',
  },
};

/** Shared by the two message searches. */
const searchWindowProps = {
  after: { type: 'string', description: 'Only messages after this Unix timestamp (inclusive).' },
  before: { type: 'string', description: 'Only messages before this Unix timestamp (inclusive).' },
  sort: {
    type: 'string',
    enum: ['score', 'timestamp'],
    description: 'Sort by relevance (score, default) or by date (timestamp).',
  },
  sort_dir: { type: 'string', enum: ['asc', 'desc'], description: 'Sort direction.' },
  only_my_channels: {
    type: 'boolean',
    description: 'Limit results to channels the user is a member of. Default false.',
  },
  include_context: {
    type: 'boolean',
    description: 'Include surrounding messages for each hit (default true). false is smaller.',
  },
};

export const slackConnector = defineConnector({
  id: 'slack',
  displayName: 'Slack',
  authProviderId: 'slack',
  upstream: { kind: 'http', url: 'https://mcp.slack.com/mcp' },
  /**
   * No static `revoke` URL — discovery supplies one, and after Linear (which
   * shipped a documented endpoint that had never issued the tokens it was
   * asked to revoke) a second hardcoded copy is exactly the mistake to avoid.
   */
  /**
   * ROTATING, verified against a live exchange on 2026-08-25: `expires_in`
   * 43200 — twelve-hour access tokens — with a refresh token alongside.
   * Slack's docs add that refresh tokens are SINGLE-USE ("designed to be used
   * once… revoked after a short grace period"), which is Linear's shape on a
   * faster clock, and why the refresher's single-flight lease is mandatory
   * here: two concurrent refreshes spend the same refresh token, and the
   * second rotation invalidates the token the first request is still holding.
   *
   * Rotation is a per-app dashboard toggle that CANNOT be turned off once on.
   * Roster's app has it on deliberately — a stolen access token dies within
   * twelve hours, and the refresher exists precisely to make that free.
   */
  tokenLongevity: 'rotating',
  /**
   * Hand-registered: `ROSTER_OAUTH_SLACK_CLIENT_ID` / `_CLIENT_SECRET`.
   *
   * Not a choice. Slack publishes no `registration_endpoint`, and its token
   * endpoint advertises only `client_secret_post` (probed live 2026-08-25) —
   * no `none` — so the client is confidential and must authenticate.
   */
  clientRegistration: 'static',
  /**
   * Exactly what the exposed tools use. The Slack app's manifest must request
   * the same set (see docs/connectors.md).
   *
   * The granular `search:read.*` scopes are the ones Slack's MCP search tools
   * run on. The legacy broad `search:read` is deliberately absent — it is also
   * on Slack's prohibited list for Marketplace apps, so requesting it now
   * would only have to be walked back later. The four `*:history` scopes feed
   * the channel/thread readers; the four `*:read` scopes feed channel search
   * and member listing; `users:read` + `users:read.email` feed people search,
   * profiles and identity; `chat:write` is the one write, gated below.
   */
  scopes: [
    'search:read.public',
    'search:read.private',
    'search:read.im',
    'search:read.mpim',
    'search:read.users',
    'search:read.files',
    'channels:history',
    'groups:history',
    'im:history',
    'mpim:history',
    'channels:read',
    'groups:read',
    'im:read',
    'mpim:read',
    'users:read',
    'users:read.email',
    'chat:write',
  ],
  /**
   * Rotation-era shapes. Redaction's built-in `slack` pattern (`xox[baprs]-…`)
   * predates token rotation: on a rotating ACCESS token (`xoxe.xoxp-…`) it
   * matches only the tail after the dot, leaving the prefix in the clear and
   * failing the whole-token guarantee — and on a REFRESH token (`xoxe-…`) it
   * matches nothing at all. Both shapes below were checked by character class
   * against the live credentials issued 2026-08-25 (matched in full; never
   * logged). The `-` sits first in the class so it stays a literal.
   */
  secretPatterns: [
    { name: 'slack-rotating-access', re: /\bxoxe\.xox[a-z]-[-A-Za-z0-9]{20,}/g },
    { name: 'slack-refresh', re: /\bxoxe-[-A-Za-z0-9]{20,}/g },
  ],
  identity: {
    /**
     * The upstream documents `user_id` as "defaults to current user if not
     * provided" — the self-referential call this hook exists for, so no SDK
     * addition was needed. `detailed` is REQUIRED: the concise format returns
     * a prose blob with no user id in it at all.
     */
    tool: 'slack_read_user_profile',
    args: { response_format: 'detailed' },
    extract: (result: unknown) => {
      // The tool answers { result: "User ID: U…\nUsername: …\nEmail: …\n…" } —
      // labeled lines, not fields. Format captured verbatim from a live
      // 2026-08-25 response; the fixture in the test suite is that response
      // with the values swapped.
      const text =
        typeof (result as { result?: unknown } | undefined)?.result === 'string'
          ? (result as { result: string }).result
          : '';
      const userId = /^User ID: (\S+)$/m.exec(text)?.[1];
      if (!userId) {
        throw new Error('slack_read_user_profile returned no "User ID:" line');
      }
      const email = /^Email: (\S+@\S+)$/m.exec(text)?.[1] ?? null;
      const realName = /^Real Name: (.+)$/m.exec(text)?.[1]?.trim();
      return {
        // A Slack user id is minted PER WORKSPACE, like Linear's
        // per-organisation ids — and unlike Linear, nothing in this response
        // names the workspace. That is safe exactly as long as one client
        // serves one workspace, which is what an internal app is. Serving
        // several workspaces from one client would have to revisit this with
        // a team-qualified id from the token response, which carries `team.id`.
        providerAccountId: userId,
        accountEmail: email,
        label: realName || undefined,
      };
    },
  },
  /**
   * TEN tools out of eleven — and unlike Gmail's six-of-twenty-two, this list
   * is names-as-upstream: Slack already prefixes everything `slack_`, so
   * nothing needs renaming and `upstreamName` is omitted throughout.
   *
   * What is left out, and why. `slack_schedule_message` is a write that FIRES
   * LATER: the write gate would confirm it at scheduling time, and the effect
   * lands when nobody is watching, up to 120 days on. That inversion — consent
   * now, consequence unattended — is deliberately out of the first surface.
   *
   * The two writes kept are both gated. `slack_send_message_draft` mirrors
   * Gmail's posture (prepare, let the human send); `slack_send_message`
   * actually sends, which Gmail never does — the difference is deliberate:
   * Slack has no restricted-scope reviewer to satisfy, the app serves only its
   * own workspace, and the write gate's per-action human confirmation is the
   * control that makes a real send survivable (owner's decision, 2026-08-25).
   *
   * Trimmed from the upstream schemas on purpose: `context_channel_id` and
   * `max_context_length` (search-result boosting knobs the model does not
   * need), `include_locale`, `include_deleted`, `include_archived`,
   * `include_bots`, `unfurl_app_links` (presentation detail), and
   * `content_types` (messages and files arrive together by default).
   */
  tools: [
    {
      name: 'slack_search_public',
      description:
        'Search messages and files in PUBLIC channels only, using Slack search syntax ' +
        '(e.g. "bug report in:#dev from:@jane").',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Slack search query.' },
          ...searchWindowProps,
          ...pagingProps,
          ...responseFormatProp,
        },
        required: ['query'],
      },
    },
    {
      name: 'slack_search_public_and_private',
      description:
        'Search messages and files across everything the account can see: public and ' +
        'private channels, group DMs and DMs.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Slack search query.' },
          channel_types: {
            type: 'string',
            description:
              'Comma-separated subset of public_channel, private_channel, mpim, im. ' +
              'Defaults to all four.',
          },
          ...searchWindowProps,
          ...pagingProps,
          ...responseFormatProp,
        },
        required: ['query'],
      },
    },
    {
      name: 'slack_search_channels',
      description: 'Find channels by name or description; returns names, ids, topics and purposes.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Channel name or description fragment.' },
          channel_types: {
            type: 'string',
            description:
              'Comma-separated subset of public_channel, private_channel. Defaults to public only.',
          },
          ...pagingProps,
          ...responseFormatProp,
        },
        required: ['query'],
      },
    },
    {
      name: 'slack_search_users',
      description: 'Find people by name, email, or profile attributes (title, department).',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Name, email, or profile text (e.g. "engineering -intern").',
          },
          ...pagingProps,
          ...responseFormatProp,
        },
        required: ['query'],
      },
    },
    {
      name: 'slack_read_channel',
      description:
        'Read messages from a channel, group or DM, newest first. To read a DM, pass the ' +
        'other person’s user id as channel_id.',
      inputSchema: {
        type: 'object',
        properties: {
          channel_id: {
            type: 'string',
            description: 'Channel id (C…), group id, or a user id (U…) to read that DM.',
          },
          latest: { type: 'string', description: 'End of the time range (Slack ts).' },
          oldest: { type: 'string', description: 'Start of the time range (Slack ts).' },
          ...pagingProps,
          ...responseFormatProp,
        },
        required: ['channel_id'],
      },
    },
    {
      name: 'slack_read_thread',
      description: 'Read one thread: the parent message and its replies.',
      inputSchema: {
        type: 'object',
        properties: {
          channel_id: { type: 'string', description: 'Channel the thread lives in.' },
          message_ts: {
            type: 'string',
            description: 'Parent message timestamp, e.g. "1234567890.123456".',
          },
          latest: { type: 'string', description: 'End of the time range (Slack ts).' },
          oldest: { type: 'string', description: 'Start of the time range (Slack ts).' },
          ...pagingProps,
          ...responseFormatProp,
        },
        required: ['channel_id', 'message_ts'],
      },
    },
    {
      name: 'slack_read_user_profile',
      description:
        'Profile for one user: contact info, status, timezone, organisation. Defaults to ' +
        'the connected account itself when user_id is omitted.',
      inputSchema: {
        type: 'object',
        properties: {
          user_id: { type: 'string', description: 'User id (U…). Omit for the current user.' },
          ...responseFormatProp,
        },
      },
    },
    {
      name: 'slack_list_channel_members',
      description: 'List the members of a channel, group, or group DM.',
      inputSchema: {
        type: 'object',
        properties: {
          channel_id: { type: 'string', description: 'Channel id to list members of.' },
          response_format: {
            type: 'string',
            enum: ['detailed', 'concise', 'ids_only'],
            description: 'detailed (default), concise, or ids_only.',
          },
          ...pagingProps,
        },
        required: ['channel_id'],
      },
    },
    {
      name: 'slack_send_message_draft',
      description:
        'Prepare a draft message in a channel or DM. Saves to the user’s "Drafts & Sent" ' +
        'in Slack — nothing is sent until the user sends it there.',
      // A write to the account's drafts, so the gate confirms it.
      mutates: true,
      inputSchema: {
        type: 'object',
        properties: {
          channel_id: { type: 'string', description: 'Channel or user id to draft to.' },
          message: { type: 'string', description: 'Message content, standard markdown.' },
          thread_ts: {
            type: 'string',
            description: 'Parent message timestamp, to draft a thread reply.',
          },
        },
        required: ['channel_id', 'message'],
      },
    },
    {
      name: 'slack_send_message',
      description:
        'Send a message to a channel or DM as the connected user. To DM someone, use their ' +
        'user id as channel_id. Every send is confirmed by the user first.',
      mutates: true,
      inputSchema: {
        type: 'object',
        properties: {
          channel_id: { type: 'string', description: 'Channel or user id to send to.' },
          message: { type: 'string', description: 'Message content, standard markdown.' },
          thread_ts: {
            type: 'string',
            description: 'Parent message timestamp, to reply in a thread.',
          },
          reply_broadcast: {
            type: 'boolean',
            description: 'Also send a thread reply to the whole channel.',
          },
          draft_id: {
            type: 'string',
            description: 'Draft to delete after sending, when sending a prepared draft.',
          },
        },
        required: ['channel_id', 'message'],
      },
    },
  ],
});

/**
 * Stacklist connector. Stacklist's official remote MCP server
 * (`mcp.stacklist.com/mcp`) takes an injected bearer token, so this is the
 * Linear pattern: a pure HTTP upstream, with Roster registering itself by
 * dynamic client registration and PKCE. No app of your own, no settings.
 *
 * One connection is one Stacklist login. The workspaces that person belongs to
 * are reached through it, by id, as in Stacklist's own server; several logins,
 * each under its own name, is what Roster adds.
 *
 * Verified live 2026-12-08 against a real account (`initialize`, `tools/list`,
 * `get_profile`, one token refresh). The server lists 59 tools. Roster offers
 * all of them but `list_collections` and `update_collection`, which Stacklist
 * has retired: they change nothing and only point to the page tools.
 * `roster_call` still reaches them, always behind approval.
 *
 * Schemas are Stacklist's own, unchanged: they are small (under 2 KB each), and
 * already list every field each tool takes and nothing else. Stacklist labels
 * every tool, so `mutates` follows its `readOnlyHint` (a test holds each read
 * to the label in the recorded tool list) and `destructive` its
 * `destructiveHint`, as listed on 2026-12-08 (the gateway's annotation test
 * pins which writes are destructive).
 *
 * Stacklist's own two-step confirmations work as they do anywhere else, and
 * both calls are writes: `delete_stack` and `remove_cards` take
 * `confirmed: true`, `update_stack` takes `confirmRemoveCards` when it would
 * drop cards, `manage_featured_stacks` takes `confirmed` before featuring a
 * private stack, and the persona tools hand back a `confirmToken`. On an
 * account set to ask, Roster asks before each call; on a trusted account it
 * asks before neither, and Stacklist's own step is the only check left.
 *
 * Stacklist's authorization server advertises no `revocation_endpoint`. On
 * disconnect Roster deletes its copy of the tokens and says that Stacklist
 * cannot be asked to revoke them.
 */

import { defineConnector } from '@roster/connector-sdk';
import { stacksTools } from './tools/stacks';
import { articlesTools } from './tools/articles';
import { discoveryTools } from './tools/discovery';
import { profileTools } from './tools/profile';
import { workspacesTools } from './tools/workspaces';
import { personasTools } from './tools/personas';
import { surfacesTools } from './tools/surfaces';
import { helpTools } from './tools/help';

export const stacklistConnector = defineConnector({
  id: 'stacklist',
  displayName: 'Stacklist',
  authProviderId: 'stacklist',
  upstream: { kind: 'http', url: 'https://mcp.stacklist.com/mcp' },
  /**
   * Access tokens last one hour (`expires_in: 3600`). Each refresh returns a
   * NEW refresh token (observed 2026-12-08), so Roster keeps the newest one.
   */
  tokenLongevity: 'rotating',
  /**
   * The access token is a JWT, which Roster's built-in `jwt` pattern masks;
   * declaring it again here would match every access token twice.
   *
   * The refresh token is a short opaque string with no prefix, which cannot be
   * told from an id or a slug, and redaction runs over every tool result, not
   * only logs. So, as for Craft, the pattern matches only where the token is
   * labelled as one: a `refresh_token` key in JSON (escaped or not) or a form
   * body. That is how a refresh token appears in what Roster handles; it is
   * never sent to Stacklist's MCP server.
   *
   * Two limits keep it safe next to the other connectors' patterns, which all
   * run on every line:
   *   - the whitespace around `:` or `=` is bounded, so a long run of spaces in
   *     a tool result cannot make the lookbehind rescan it at every position;
   *   - it stops short of a value that runs on with `:` or `.`, so it never
   *     masks only the first part of another provider's token (Notion's,
   *     Linear's and Cloudflare's are `<id>:<secret>…`) and leaves the rest
   *     for that provider's pattern, which then no longer sees its prefix.
   */
  secretPatterns: [
    {
      name: 'stacklist-refresh',
      re: /(?<=refresh_token\\?["']?[ \t]{0,8}[:=][ \t]{0,8}\\?["']?)[A-Za-z0-9_-]{8,64}(?![A-Za-z0-9_:.-])/g,
    },
  ],
  identity: {
    tool: 'get_profile',
    args: {},
    extract: (result: unknown) => {
      const data = (
        result as { data?: { userId?: unknown; email?: unknown; username?: unknown } } | null
      )?.data;
      if (typeof data?.userId !== 'string' || data.userId.length === 0) {
        throw new Error('Stacklist get_profile returned no user id');
      }
      return {
        providerAccountId: data.userId,
        accountEmail: typeof data.email === 'string' && data.email ? data.email : null,
        label: typeof data.username === 'string' && data.username ? data.username : undefined,
      };
    },
  },
  tools: [
    ...stacksTools,
    ...articlesTools,
    ...discoveryTools,
    ...profileTools,
    ...workspacesTools,
    ...personasTools,
    ...surfacesTools,
    ...helpTools,
  ],
});

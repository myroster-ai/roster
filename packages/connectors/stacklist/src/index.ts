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
 * every tool, so `mutates` and `destructive` follow its `readOnlyHint` and
 * `destructiveHint`, and a test holds each read to its label.
 *
 * Stacklist's own two-step confirmations (deleting a stack, generating or
 * confirming a persona) work as they do anywhere else: both calls are writes,
 * so Roster asks before each one.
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
   * Two shapes, read off live tokens by character class only (never logged):
   *
   *   access  : a JWT, `eyJ…` in three base64url segments (70/867/43
   *             characters). Roster's built-in `jwt` pattern masks it, and the
   *             conformance test checks that against this shape. Declaring it
   *             again here would match every access token twice.
   *   refresh : 12 characters of [a-z0-9], no prefix and no separators, the
   *             same shape after a refresh.
   *
   * Twelve lowercase letters and digits cannot be told from data: an id, a
   * slug or a word with a number in it has that shape, and redaction runs over
   * every tool result, not only logs. So, as for Craft, the refresh pattern
   * matches only where the token is labelled as one: a `refresh_token` key in
   * JSON (escaped or not) or a form body. That is how a refresh token appears
   * in what Roster handles; it is never sent to Stacklist's MCP server.
   *
   * The length range sits around the observed 12, so a small change in
   * Stacklist's format still matches; the class takes upper case, `_` and `-`
   * for the same reason. Craft's own labelled pattern starts at 160
   * characters, so the two never match the same token.
   */
  secretPatterns: [
    {
      name: 'stacklist-refresh',
      re: /(?<=refresh_token\\?["']?\s*[:=]\s*\\?["']?)[A-Za-z0-9_-]{8,64}(?![A-Za-z0-9_-])/g,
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

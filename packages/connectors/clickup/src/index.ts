/**
 * ClickUp connector. ClickUp's official remote MCP server
 * (`mcp.clickup.com/mcp`) takes an injected bearer token, so this is the Linear
 * pattern: a pure HTTP upstream, with Roster registering itself by dynamic
 * client registration and PKCE. No app of your own, no settings.
 *
 * Verified live 2026-12-03 against a real workspace (`initialize`,
 * `tools/list`, `clickup_get_user`, `clickup_get_workspace_hierarchy`):
 *  - The server keeps no session (no `mcp-session-id`), and lists 75 tools.
 *    Roster offers a curated set for finding and reading tasks, lists and
 *    docs, and for creating and updating tasks and comments. Everything else
 *    (chat, time tracking, deletes, ClickUp's bulk operator) is reachable
 *    through `roster_call`, always behind approval.
 *  - ClickUp's sign-in decides which workspaces a connection may use. Every
 *    tool takes an optional `workspace_id`, needed only when the connection
 *    covers more than one; a workspace it does not cover is refused ("not
 *    accessible in this session").
 *  - There is no revocation endpoint. Disconnecting deletes Roster's copy of
 *    the token; the person removes the app in ClickUp's settings themselves.
 *
 * Schemas here are Roster's own, shorter than ClickUp's. A read tool names the
 * fields an assistant needs and lets the rest through, so ClickUp's other
 * options still work. A write tool lists every field it takes and nothing
 * else: the gateway refuses an undeclared argument on a write, so that nothing
 * reaches ClickUp that the approval prompt did not show.
 *
 * Roster's tool names are ClickUp's own: they already carry the `clickup_`
 * prefix.
 */

import { defineConnector } from '@roster/connector-sdk';
import { tasksTools } from './tools/tasks';
import { commentsTools } from './tools/comments';
import { chatTools } from './tools/chat';
import { docsTools } from './tools/docs';
import { structureTools } from './tools/structure';
import { timeTools } from './tools/time';
import { peopleTools } from './tools/people';

export const clickupConnector = defineConnector({
  id: 'clickup',
  displayName: 'ClickUp',
  authProviderId: 'clickup',
  upstream: { kind: 'http', url: 'https://mcp.clickup.com/mcp' },
  /**
   * The token response carries `expires_in: 315360000` (ten years) and no
   * refresh token; ClickUp's registration offers only `authorization_code`.
   * In practice the token does not expire, so there is nothing to refresh.
   */
  tokenLongevity: 'non_expiring',
  /**
   * The access token is an encrypted JWT (JWE, `{"alg":"dir","enc":"A256GCM"}`)
   * in five dot-separated parts: header, an empty key part, IV, ciphertext and
   * tag. Read off a live token on 2026-12-03 by length and character class only
   * (never logged): 52, 0, 16, 359 and 22 characters. The built-in `jwt`
   * pattern wants three non-empty parts, so it never matches this one.
   *
   * The key part must be empty, as `dir` makes it. A JWE with a filled key part
   * would be caught first by the built-in `jwt` pattern, which runs before this
   * one and masks only its first three parts, so this pattern could not finish
   * the job; matching only the shape ClickUp issues keeps that from passing a
   * test unnoticed. The floors sit below the observed lengths. As with the
   * built-in pattern, a match may only start where the run of token characters
   * starts, so hostile text cannot make every `-eyJ` restart a scan to the end
   * of the line.
   */
  secretPatterns: [
    {
      name: 'clickup-jwe',
      re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{16,}/g,
    },
  ],
  identity: {
    tool: 'clickup_get_user',
    args: {},
    extract: (result: unknown) => {
      const r = result as { id?: unknown; email?: unknown; username?: unknown } | null;
      // A positive whole number, which ClickUp sends as a number. Digits in a
      // string are taken too, so a change of JSON type cannot strand accounts.
      const id = typeof r?.id === 'number' && Number.isSafeInteger(r.id) ? String(r.id) : r?.id;
      if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id)) {
        throw new Error('ClickUp get_user returned no user id');
      }
      return {
        // A ClickUp user id is global: one login, whichever workspaces this
        // connection covers. So one login is one Roster account; two logins
        // (a work and a personal one) can be connected under two names.
        providerAccountId: id,
        accountEmail: typeof r?.email === 'string' ? r.email : null,
        label: typeof r?.username === 'string' ? r.username : undefined,
      };
    },
  },
  tools: [
    ...tasksTools,
    ...commentsTools,
    ...chatTools,
    ...docsTools,
    ...structureTools,
    ...timeTools,
    ...peopleTools,
  ],
});

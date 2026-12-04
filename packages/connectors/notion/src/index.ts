/**
 * Notion connector. Notion's official remote MCP server (`mcp.notion.com/mcp`)
 * takes an injected bearer token, so this is the Linear pattern: a pure HTTP
 * upstream, with Roster registering itself by dynamic client registration and
 * PKCE. No integration of your own, no settings.
 *
 * One connection covers one Notion WORKSPACE: Notion's sign-in asks which
 * workspace to connect, and the token response names it. Several workspaces,
 * each under its own name, is what Roster adds.
 *
 * Verified live 2026-12-01 against a real workspace (`initialize`,
 * `tools/list`, `notion-get-self`, one token refresh). The server lists 77
 * tools (checked again 2026-12-04). Roster offers all of them but Notion's own
 * AI features: its agents and their sessions, its AI skills and memory, the
 * sidebar, and its setup guides. `roster_call` reaches those, always behind
 * approval.
 *
 * Schemas here are Roster's own, shorter than Notion's (some of which run past
 * 20 KB). A read tool names the fields an assistant needs and lets the rest
 * through, so Notion's advanced options still work. A write tool lists every
 * field it takes and nothing else: the gateway refuses an undeclared argument
 * on a write, so that nothing reaches Notion that the approval prompt did not
 * show. Notion's own
 * descriptions point the assistant at `notion://docs/...` resources for the
 * details; `notion_fetch` reads those.
 *
 * Revocation comes from discovery: Notion's authorization server advertises
 * `revocation_endpoint: https://mcp.notion.com/token`.
 */

import { defineConnector } from '@roster/connector-sdk';
import { pagesTools } from './tools/pages';
import { databasesTools } from './tools/databases';
import { commentsTools } from './tools/comments';
import { historyTools } from './tools/history';
import { filesTools } from './tools/files';
import { peopleTools } from './tools/people';
import { meetingsTools } from './tools/meetings';

export const notionConnector = defineConnector({
  id: 'notion',
  displayName: 'Notion',
  authProviderId: 'notion',
  upstream: { kind: 'http', url: 'https://mcp.notion.com/mcp' },
  /**
   * Access tokens last eight hours (`expires_in: 28800`). Each refresh returns
   * a new refresh token under the same grant. Observed 2026-12-01: the previous
   * refresh token was still accepted once afterwards, so Notion allows some
   * reuse, but Roster keeps the newest one regardless.
   */
  tokenLongevity: 'rotating',
  /**
   * One shape for access and refresh tokens, read off two of each by character
   * class only (never logged): `<user uuid>:<16 characters>:<32 characters>`,
   * 86 characters. The tail is mostly alphanumeric, but a refresh token issued
   * by a refresh carried a `_` where the first one had none, so the tail class
   * takes `_` and `-` too (Linear's tokens, from the same kind of server, do the
   * same). The first segment is the Notion user id,
   * which is not secret on its own; the pattern requires both tail segments,
   * so a bare UUID, or a UUID followed by ordinary words, is left alone.
   *
   * The tail floors (12 and 24) sit below the observed lengths so that a small
   * change in Notion's format still matches, and well above the length of
   * ordinary colon-separated words.
   */
  secretPatterns: [
    {
      name: 'notion-oauth',
      re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[-A-Za-z0-9_]{12,}:[-A-Za-z0-9_]{24,}/g,
    },
  ],
  identity: {
    tool: 'notion-get-self',
    args: {},
    extract: (result: unknown) => {
      const r = result as {
        workspace?: { id?: unknown; name?: unknown };
        user?: { id?: unknown; email?: unknown; name?: unknown };
      } | null;
      const workspaceId = r?.workspace?.id;
      const userId = r?.user?.id;
      if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
        throw new Error('Notion get-self returned no workspace id');
      }
      if (typeof userId !== 'string' || userId.length === 0) {
        throw new Error('Notion get-self returned no user id');
      }
      return {
        // A Notion user id is the SAME in every workspace the person belongs
        // to, so it cannot tell two of their workspaces apart. The workspace
        // alone cannot tell two people apart in one. Together they are the
        // account.
        providerAccountId: `${workspaceId}/${userId}`,
        accountEmail: typeof r?.user?.email === 'string' ? r.user.email : null,
        label: typeof r?.workspace?.name === 'string' ? r.workspace.name : undefined,
      };
    },
  },
  tools: [
    ...pagesTools,
    ...databasesTools,
    ...commentsTools,
    ...historyTools,
    ...filesTools,
    ...peopleTools,
    ...meetingsTools,
  ],
});

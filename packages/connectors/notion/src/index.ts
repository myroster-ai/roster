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
 * tools; Roster offers a curated set for pages, databases, comments and people.
 * Everything else, calendars and Notion's own agents included, is reachable
 * through `roster_call`, always behind approval.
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

const pageId = { type: 'string', description: 'Page ID (with or without dashes) or Notion URL.' };
const schema =
  (additionalProperties: boolean) =>
  (properties: Record<string, unknown>, required: string[] = []) => ({
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties,
  });
/** Reads: the named fields, plus anything else Notion accepts. */
const open = schema(true);
/** Writes: exactly the named fields. */
const closed = schema(false);
const position = {
  type: 'object',
  description:
    'Where on a parent page: {"type": "start"}, {"type": "end"}, or ' +
    '{"type": "after_content", "anchor": "text copied from the page"}.',
};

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
    {
      name: 'notion_search',
      upstreamName: 'notion-search',
      description:
        'Search pages and databases in the workspace, or look up a person by name or email ' +
        '(query_type "user").',
      inputSchema: open(
        {
          query: { type: 'string', description: 'Short, specific keywords, or a name or email.' },
          query_type: { type: 'string', enum: ['internal', 'user'] },
          page_url: { type: 'string', description: 'Only search under this page.' },
          teamspace_id: { type: 'string', description: 'Only search in this teamspace.' },
          page_size: { type: 'number', description: 'Max results.' },
        },
        ['query'],
      ),
    },
    {
      name: 'notion_fetch',
      upstreamName: 'notion-fetch',
      description:
        'Read a page, database or data source by URL or ID, as Notion-flavoured Markdown. ' +
        'Also reads Notion docs, e.g. id "notion://docs/notion-flavored-markdown-spec", which ' +
        'describes the Markdown that the create and update tools expect.',
      inputSchema: open(
        {
          id: { type: 'string', description: 'URL or ID of the page, database or data source.' },
          include_discussions: { type: 'boolean', description: 'Show comment threads.' },
        },
        ['id'],
      ),
    },
    {
      name: 'notion_query_database',
      upstreamName: 'notion-query-data-sources',
      description:
        'Query rows of a database. Fetch the database first for its collection:// URL and ' +
        'columns. Everything goes inside `data`, e.g. {"data": {"mode": "rows", ' +
        '"data_source_url": "collection://…", "limit": 20}}, or SQL: {"data": ' +
        '{"data_source_urls": ["collection://…"], "query": "SELECT * FROM [collection://…] ' +
        'WHERE Status = ?", "params": ["Done"]}}.',
      inputSchema: open(
        { data: { type: 'object', description: 'The query: mode, data source URL(s), filters.' } },
        ['data'],
      ),
    },
    {
      name: 'notion_get_comments',
      upstreamName: 'notion-get-comments',
      description: 'Read the comments and discussions on a page.',
      inputSchema: open(
        {
          page_id: pageId,
          include_resolved: { type: 'boolean', description: 'Include resolved discussions.' },
        },
        ['page_id'],
      ),
    },
    {
      name: 'notion_get_users',
      upstreamName: 'notion-get-users',
      description:
        'List people in the workspace, or find one by name or email. user_id "self" is you.',
      inputSchema: open({
        query: { type: 'string', description: 'Name or email to filter by.' },
        user_id: { type: 'string', description: 'One user id, or "self".' },
      }),
    },
    {
      name: 'notion_get_teams',
      upstreamName: 'notion-get-teams',
      description: 'List the teamspaces in the workspace.',
      inputSchema: open({ query: { type: 'string', description: 'Filter by name.' } }),
    },
    {
      name: 'notion_create_pages',
      upstreamName: 'notion-create-pages',
      description:
        'Create one or more pages, each with properties (a title, or database columns) and ' +
        'Markdown content. Without a parent they are private pages.',
      mutates: true,
      destructive: false,
      inputSchema: closed(
        {
          pages: {
            type: 'array',
            description:
              'Pages to create: [{"properties": {"title": "…"}, "content": "Markdown…"}].',
            items: { type: 'object' },
          },
          parent: {
            type: 'object',
            description:
              'Where to create them: {"page_id": "…"}, {"data_source_id": "…"} or ' +
              '{"teamspace_id": "…"}.',
          },
          position,
        },
        ['pages'],
      ),
    },
    {
      name: 'notion_update_page',
      upstreamName: 'notion-update-page',
      description:
        'Change a page. command "update_properties" (with properties), "insert_content" ' +
        '(with content), "update_content" (with content_updates: [{old_str, new_str}]) or ' +
        '"replace_content" (with new_str).',
      mutates: true,
      // "replace_content" overwrites the page.
      destructive: true,
      inputSchema: closed(
        {
          page_id: pageId,
          command: {
            type: 'string',
            enum: [
              'update_properties',
              'update_content',
              'replace_content',
              'insert_content',
              'apply_template',
            ],
          },
          properties: { type: 'object', description: 'For update_properties.' },
          content: { type: 'string', description: 'Markdown, for insert_content.' },
          content_updates: {
            type: 'array',
            description: 'For update_content: [{"old_str": "…", "new_str": "…"}].',
            items: { type: 'object' },
          },
          new_str: { type: 'string', description: 'The whole new content, for replace_content.' },
          position,
          allow_deleting_content: {
            type: 'boolean',
            description:
              'Allow update_content or replace_content to delete child pages and databases. ' +
              'Leave unset: Notion then refuses and lists what would be deleted.',
          },
          template_id: { type: 'string', description: 'For apply_template.' },
          icon: { type: 'string', description: 'An emoji or image URL.' },
          cover: { type: 'string', description: 'An image URL.' },
        },
        ['page_id', 'command'],
      ),
    },
    {
      name: 'notion_create_comment',
      upstreamName: 'notion-create-comment',
      description:
        'Comment on a page, on a piece of its text (selection_with_ellipsis), or reply in a ' +
        'discussion (discussion_id).',
      mutates: true,
      destructive: false,
      inputSchema: closed(
        {
          page_id: pageId,
          markdown: { type: 'string', description: 'The comment.' },
          selection_with_ellipsis: {
            type: 'string',
            description: '~10 characters from each end of the text to comment on, joined by "...".',
          },
          discussion_id: { type: 'string', description: 'Discussion to reply in.' },
          reply_to_comment_id: { type: 'string', description: 'Comment to reply to.' },
        },
        ['page_id', 'markdown'],
      ),
    },
  ],
});

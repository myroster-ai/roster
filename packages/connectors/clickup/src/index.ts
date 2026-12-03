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

const schema =
  (additionalProperties: boolean) =>
  (properties: Record<string, unknown>, required: string[] = []) => ({
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties,
  });
/** Reads: the named fields, plus anything else ClickUp accepts. */
const open = schema(true);
/** Writes: exactly the named fields. */
const closed = schema(false);

const workspaceId = {
  type: 'string',
  description: 'Workspace ID (digits). Only needed when this account covers several workspaces.',
};
const taskId = { type: 'string', description: "Task ID, or a custom ID such as 'DEV-1234'." };
const strings = (description: string) => ({
  type: 'array',
  items: { type: 'string' },
  description,
});
const people = strings('"me", emails, usernames or user IDs.');
const date = (what: string) => ({
  type: 'string',
  description:
    `${what}, YYYY-MM-DD or YYYY-MM-DD HH:MM. For "today" or "tomorrow", call ` +
    'clickup_get_user first: its current_time is in the account’s own timezone.',
});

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
    {
      name: 'clickup_search',
      description:
        'Search tasks, docs, chats and other content by keyword. When the answer has ' +
        'next_cursor, call again with it to get the rest.',
      inputSchema: open({
        keywords: { type: 'string', description: 'Specific keywords.' },
        filters: {
          type: 'object',
          description: 'E.g. {"assignees": ["me"], "asset_types": ["task"]}.',
        },
        count: { type: 'number', description: 'Results per page.' },
        cursor: { type: 'string', description: 'next_cursor from the previous answer.' },
        workspace_id: workspaceId,
      }),
    },
    {
      name: 'clickup_filter_tasks',
      description:
        'List tasks by list, status, assignee, tag or due date. About 100 per call: when ' +
        'has_more is true, call again with page set to next_page.',
      inputSchema: open({
        list_ids: strings('List IDs.'),
        space_ids: strings('Space IDs.'),
        statuses: strings('Status names.'),
        assignees: people,
        tags: strings('Tag names.'),
        due_date_from: date('Due on or after'),
        due_date_to: date('Due on or before'),
        include_closed: { type: 'boolean', description: 'Include closed tasks.' },
        page: { type: 'number', description: 'next_page from the previous answer.' },
        workspace_id: workspaceId,
      }),
    },
    {
      name: 'clickup_get_task',
      description:
        'Read one task. Large sections come back as counts unless named in include, e.g. ' +
        '["description", "subtasks", "custom_fields"].',
      inputSchema: open(
        {
          task_id: taskId,
          include: strings('Sections to return in full.'),
          workspace_id: workspaceId,
        },
        ['task_id'],
      ),
    },
    {
      name: 'clickup_get_task_comments',
      description: 'Read the comments on a task.',
      inputSchema: open({ task_id: taskId, workspace_id: workspaceId }, ['task_id']),
    },
    {
      name: 'clickup_get_workspace_hierarchy',
      description: 'List the spaces, folders and lists in the workspace, to find where tasks live.',
      inputSchema: open({
        max_depth: {
          type: 'string',
          enum: ['0', '1', '2'],
          description: '"0" spaces, "1" and folders, "2" and lists (the default).',
        },
        cursor: { type: 'string', description: 'next_cursor from the previous answer.' },
        workspace_id: workspaceId,
      }),
    },
    {
      name: 'clickup_get_list',
      description: 'Read a list by ID or name: its ID, space and statuses.',
      inputSchema: open({
        list_id: { type: 'string', description: 'List ID.' },
        list_name: { type: 'string', description: 'List name, as shown in ClickUp.' },
        workspace_id: workspaceId,
      }),
    },
    {
      name: 'clickup_list_document_pages',
      description: 'List the pages of a ClickUp doc, without their content.',
      inputSchema: open(
        {
          document_id: { type: 'string', description: "Doc ID, e.g. 'ad-909705'." },
          workspace_id: workspaceId,
        },
        ['document_id'],
      ),
    },
    {
      name: 'clickup_get_document_pages',
      description: 'Read the content of pages in a ClickUp doc.',
      inputSchema: open(
        {
          document_id: { type: 'string', description: "Doc ID, e.g. 'ad-909705'." },
          page_ids: strings('Page IDs, from clickup_list_document_pages.'),
          content_format: { type: 'string', enum: ['text/md', 'text/plain'] },
          workspace_id: workspaceId,
        },
        ['document_id', 'page_ids'],
      ),
    },
    {
      name: 'clickup_find_member_by_name',
      description: 'Find a workspace member by name or email, e.g. to get their user ID.',
      inputSchema: open(
        {
          name_or_email: { type: 'string', description: 'Name, username or email.' },
          workspace_id: workspaceId,
        },
        ['name_or_email'],
      ),
    },
    {
      name: 'clickup_get_user',
      description:
        'Who this account is, and the current date and time in its ClickUp timezone. Call it ' +
        'before turning "today" or "this week" into a date.',
      inputSchema: open({ workspace_id: workspaceId }),
    },
    {
      name: 'clickup_create_task',
      description:
        'Create a task in a list. Find the list ID first (clickup_get_list by name). Tags ' +
        'that do not exist yet are created.',
      mutates: true,
      destructive: false,
      inputSchema: closed(
        {
          name: { type: 'string', description: 'Task name.' },
          list_id: { type: 'string', description: 'List ID.' },
          markdown_description: { type: 'string', description: 'Description, in Markdown.' },
          status: { type: 'string', description: 'Status name. Omit for the list’s default.' },
          priority: { type: 'string', enum: ['urgent', 'high', 'normal', 'low'] },
          due_date: date('Due date'),
          start_date: date('Start date'),
          assignees: people,
          tags: strings('Tag names.'),
          parent: { type: 'string', description: 'Parent task ID, to create a subtask.' },
          time_estimate: { type: 'string', description: "Minutes, e.g. '90'." },
          task_type: { type: 'string', description: "Task type name, e.g. 'Bug'." },
          workspace_id: workspaceId,
        },
        ['name', 'list_id'],
      ),
    },
    {
      name: 'clickup_update_task',
      description:
        'Change a task: name, description, status, priority, dates, assignees, type or ' +
        'parent. Pass only what changes. "none" clears priority or a date.',
      mutates: true,
      // Overwrites the description, and can clear dates and priority.
      destructive: true,
      inputSchema: closed(
        {
          task_id: taskId,
          name: { type: 'string' },
          markdown_description: {
            type: 'string',
            description: 'The whole new description, in Markdown.',
          },
          status: { type: 'string', description: 'A status of the task’s list.' },
          priority: { type: 'string', enum: ['urgent', 'high', 'normal', 'low', 'none'] },
          due_date: date('Due date, or "none" to clear'),
          start_date: date('Start date, or "none" to clear'),
          assignees: people,
          time_estimate: { type: 'string', description: "Minutes, e.g. '90'." },
          task_type: { type: 'string', description: "Task type name, or 'none'." },
          parent: { type: 'string', description: 'Parent task ID, to nest it.' },
          workspace_id: workspaceId,
        },
        ['task_id'],
      ),
    },
    {
      name: 'clickup_create_comment',
      description:
        'Comment on a task, list or view, or reply to a comment (reply_to_id). Markdown. To ' +
        'mention someone, write [@Name](#user_mention#<user id>).',
      mutates: true,
      destructive: false,
      inputSchema: closed(
        {
          comment_text: { type: 'string', description: 'The comment, in Markdown.' },
          entity_type: { type: 'string', enum: ['task', 'list', 'view'] },
          entity_id: { type: 'string', description: 'ID of the task, list or view.' },
          reply_to_id: { type: 'string', description: 'Comment to reply to.' },
          notify_all: { type: 'boolean', description: 'Notify all assignees.' },
          workspace_id: workspaceId,
        },
        ['comment_text'],
      ),
    },
  ],
});

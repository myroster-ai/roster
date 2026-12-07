/**
 * Linear connector: the one Roster proves the whole pattern on. Linear's
 * official REMOTE MCP accepts an injected `Authorization: Bearer <token>`
 * directly, so this is a pure HTTP upstream with no per-account subprocess
 * (cheap at scale).
 *
 * We expose a CURATED subset of Linear's tools (never the whole surface) with
 * Roster-facing `linear_*` names mapped to the upstream tool names. The `account`
 * alias param is injected by the gateway router, so it is absent from these
 * input schemas.
 *
 * Bearer injection VERIFIED against the live upstream (2026-08-02, 62 tools):
 * `initialize` + `tools/list` succeed with a token we supply, confirming the
 * pure-HTTP-proxy pattern. Re-check with `scripts/verify-linear-upstream.mjs`.
 *
 * Note Linear's write tools are UPSERTS (`save_*`, not `create_*`): omitting
 * `id` creates, supplying it updates. Roster splits each into two tools so the
 * approval prompt says which one it is: a create tool does not declare `id`
 * (the gateway refuses an undeclared argument on a write), and an update tool
 * requires it (the gateway refuses a write missing a required argument). So a
 * create can never change an existing issue or document, and an update can
 * never create one.
 *
 * Token longevity: ROTATING, 24-hour access tokens. See the field below — this
 * was modelled as `non_expiring` on a guess, and the guess cost every connected
 * account roughly a day after it was connected.
 */

import { defineConnector } from '@roster/connector-sdk';

const teamProp = { team: { type: 'string', description: 'Team key or id.' } };
const ids = (description: string) => ({ type: 'array', items: { type: 'string' }, description });
const nullable = (type: string, description: string) => ({ type: [type, 'null'], description });
/**
 * Linear's partial edit of a description or document: an ordered list of
 * operations applied together, each anchored on text that must occur once.
 */
const patch = {
  type: 'array',
  description:
    'Edits instead of the whole text, applied in order: {"op": "replace", "old_string", ' +
    '"new_string"}, {"op": "insert_after", "anchor", "text"}, {"op": "insert_before", ' +
    '"anchor", "text"}, {"op": "append", "text"} or {"op": "prepend", "text"}. Each ' +
    'anchor must match exactly once.',
  items: { type: 'object' },
};

/** Links to add as {url, title}; Linear refuses a link without both. */
const links = (description: string) => ({
  type: 'array',
  description,
  items: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'https address.' },
      title: { type: 'string', description: 'What the link is.' },
    },
    required: ['url', 'title'],
  },
});
/** The issue fields list_issues can return (Linear's list, less SLA and triage). */
const ISSUE_FIELDS = [
  'id',
  'uuid',
  'title',
  'description',
  'projectMilestone',
  'priority',
  'estimate',
  'url',
  'gitBranchName',
  'createdAt',
  'updatedAt',
  'archivedAt',
  'completedAt',
  'startedAt',
  'canceledAt',
  'dueDate',
  'status',
  'statusType',
  'labels',
  'createdBy',
  'assignee',
  'delegate',
  'project',
  'parentId',
  'team',
  'cycleId',
];
const pageProps = {
  limit: { type: 'number', description: 'Max results per page.' },
  cursor: { type: 'string', description: 'From the previous page, when hasNextPage.' },
};

export const linearConnector = defineConnector({
  id: 'linear',
  displayName: 'Linear',
  authProviderId: 'linear',
  upstream: { kind: 'http', url: 'https://mcp.linear.app/mcp' },
  /**
   * No static `revoke` URL on purpose — revocation comes from DISCOVERY.
   *
   * Linear's public docs give `https://api.linear.app/oauth/revoke`, and that
   * was the first implementation. It never worked: tokens Roster holds are
   * issued by `https://mcp.linear.app`, a different authorization server, which
   * advertises `revocation_endpoint: https://mcp.linear.app/token`. The
   * documented endpoint answered 401 to a token it had never issued, and on one
   * run answered 200 while leaving the token fully usable.
   *
   * Verified live 2026-08-04: the discovered endpoint plus `client_id` revokes;
   * the token is 401 at the resource immediately afterwards.
   *
   * Note this covers OAuth tokens. A personal `lin_api_` key is user-managed and
   * no endpoint here will revoke it — disconnect says so rather than implying a
   * revocation that never happened.
   */
  /**
   * ROTATING, not `non_expiring` — corrected after a live account died
   * overnight.
   *
   * What the previous value cost: a test account was connected 2026-08-03T06:54Z
   * with `token_expires_at` 2026-08-04T06:49Z — a 23.92-hour grant, recorded
   * correctly in the database and read by nobody. The account sat at status
   * `active` while being completely unusable, and Roster held a valid refresh
   * token it had never once spent.
   *
   * Confirmed two ways rather than one, because the first was nearly a repeat of
   * the original mistake:
   *  - Linear's public OAuth docs state 24 hours (`expires_in: 86399`) and that
   *    each refresh returns a NEW refresh token, i.e. rotation.
   *  - `https://mcp.linear.app/.well-known/oauth-authorization-server` — the
   *    server that actually issued these tokens — advertises `refresh_token` in
   *    `grant_types_supported`. This is the one that matters: the documented
   *    `api.linear.app/oauth/token` is a DIFFERENT authorization server, and
   *    posting a refresh there would have failed exactly as revocation did.
   *
   * Rotation is why the single-flight lease is mandatory rather than advisory:
   * two concurrent refreshes each spend the same refresh token, and the second
   * rotation invalidates the first — bricking an account that was merely busy.
   *
   * Note this field is declarative. Nothing keys behaviour off it today; the
   * refresher works from `next_refresh_due_at`, which ConnectService derives
   * from the expiry the provider actually returned. That is deliberate after
   * this bug: a connector mis-declaring its own longevity must not be able to
   * strand an account again.
   */
  tokenLongevity: 'rotating',
  /**
   * Linear issues TWO unrelated token formats, and assuming one caused a real
   * miss: an earlier version declared only `lin_(api|oauth)_…`, which matched
   * personal keys and **nothing at all** of a real OAuth token.
   *
   * Shapes below were read off live credentials (decrypted from storage,
   * inspected by character class only — never logged):
   *
   *   personal API key : `lin_api_` + alphanumerics
   *   OAuth access     : 86 chars, `<hex-uuid>:<segment>:<segment>`
   *   OAuth refresh    : same, with `_` also appearing in the tail
   *
   * The tail class MUST include `:` — the token carries a second colon (around
   * offset 53), and a tail class without it stops after ~16 characters, misses
   * the `{20,}` minimum, and matches nothing at all. That is not hypothetical:
   * it is why the previous pattern here matched 0/86 characters of a real
   * token while its (invented) canary passed.
   *
   * The tail minimum is {40,}, not {20,}. The real tail is 49 characters, while
   * a {20,} floor also swallowed ordinary text like
   * `<uuid>:workspace-prod-us-east-1` — redacting account ids out of logs for no
   * benefit. 40 keeps margin in both directions; both live samples still match
   * in full.
   *
   * `-` sits FIRST in each class so it is unambiguously a literal. It was last,
   * which is also valid, but one inserted character away from silently becoming
   * a range — and the whole correctness of this connector rests on that class.
   *
   * Derived from two live samples, not documentation; if Linear changes shape,
   * the conformance canaries are where to update it.
   */
  secretPatterns: [
    { name: 'linear-api-key', re: /\blin_api_[A-Za-z0-9]{20,}/g },
    {
      name: 'linear-oauth',
      re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[-A-Za-z0-9_:]{40,}/g,
    },
  ],
  identity: {
    // `query: "me"` is required — get_user rejects an empty argument object.
    tool: 'get_user',
    args: { query: 'me' },
    extract: (result: unknown) => {
      const u = result as { id?: unknown; email?: unknown; name?: unknown };
      if (typeof u?.id !== 'string' || u.id.length === 0) {
        throw new Error('Linear get_user returned no user id');
      }
      return {
        // Linear user records are PER ORGANISATION: the same person in two orgs
        // has two ids but ONE email. Keying on email would merge two genuinely
        // separate accounts and reject the second as a duplicate. Verified live
        // against two accounts sharing one email address.
        providerAccountId: u.id,
        accountEmail: typeof u.email === 'string' ? u.email : null,
        label: typeof u.name === 'string' ? u.name : undefined,
      };
    },
  },
  tools: [
    {
      name: 'linear_list_issues',
      upstreamName: 'list_issues',
      description:
        'List or search issues by team, project, cycle, label, status, assignee, creator, ' +
        'parent or words. Ask for the "projectMilestone" field to see each issue\'s milestone.',
      inputSchema: {
        type: 'object',
        properties: {
          ...teamProp,
          query: { type: 'string', description: 'Words in the title or description.' },
          project: { type: 'string', description: 'Project name, id, identifier or slug.' },
          cycle: { type: 'string', description: 'Cycle name, number or id.' },
          label: { type: 'string', description: 'Label name or id.' },
          state: { type: 'string', description: 'Status name (e.g. "Backlog"), type or id.' },
          assignee: nullable('string', 'Name, email, id or "me"; null for unassigned.'),
          creator: { type: 'string', description: 'Name, email, id or "me".' },
          parentId: { type: 'string', description: 'Parent issue, to list its sub-issues.' },
          priority: { type: 'number', description: '0=None,1=Urgent,2=High,3=Medium,4=Low.' },
          updatedAt: { type: 'string', description: 'Updated after: ISO date or "-P7D".' },
          includeArchived: { type: 'boolean' },
          fields: {
            type: 'array',
            description: 'Fields to return; leave out for the default set.',
            // Linear refuses any other name, so the schema lists the ones it takes.
            items: { type: 'string', enum: ISSUE_FIELDS },
          },
          orderBy: { type: 'string', enum: ['createdAt', 'updatedAt'] },
          ...pageProps,
        },
      },
      mutates: false,
    },
    {
      name: 'linear_get_issue',
      upstreamName: 'get_issue',
      description: 'Get one issue by its identifier (e.g. "ENG-123").',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Issue identifier or id.' } },
        required: ['id'],
      },
      mutates: false,
    },
    {
      name: 'linear_list_teams',
      upstreamName: 'list_teams',
      description: 'List the teams the account can access.',
      inputSchema: { type: 'object', properties: {} },
      mutates: false,
    },
    {
      name: 'linear_list_projects',
      upstreamName: 'list_projects',
      description: 'List or search projects, by team, initiative, status, label or member.',
      inputSchema: {
        type: 'object',
        properties: {
          ...teamProp,
          query: { type: 'string', description: 'Words in the project name.' },
          initiative: { type: 'string', description: 'Initiative name, id or identifier.' },
          state: { type: 'string', description: 'Project status name, type or id.' },
          label: { type: 'string', description: 'Project label name or id.' },
          member: { type: 'string', description: 'Name, email, id or "me".' },
          includeMilestones: { type: 'boolean' },
          includeArchived: { type: 'boolean' },
          ...pageProps,
        },
      },
      mutates: false,
    },
    {
      name: 'linear_list_issue_statuses',
      upstreamName: 'list_issue_statuses',
      description: 'List the workflow states of a team (e.g. "In Review"), to move an issue.',
      inputSchema: { type: 'object', properties: { ...teamProp }, required: ['team'] },
      mutates: false,
    },
    {
      name: 'linear_list_documents',
      upstreamName: 'list_documents',
      description: 'List or search documents, optionally under a project or team.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Words in the title or content.' },
          projectId: { type: 'string', description: 'Project id, identifier or slug.' },
          teamId: { type: 'string', description: 'Team id.' },
          limit: { type: 'number', description: 'Max documents to return.' },
          cursor: { type: 'string', description: 'From the previous page, when hasNextPage.' },
        },
      },
      mutates: false,
    },
    {
      name: 'linear_get_document',
      upstreamName: 'get_document',
      description: 'Read a document by id or slug, as Markdown.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Document id or slug.' } },
        required: ['id'],
      },
      mutates: false,
    },
    {
      name: 'linear_get_status_updates',
      upstreamName: 'get_status_updates',
      description: 'Read project updates (type "project"), newest first, or one by id.',
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['project', 'initiative'] },
          project: { type: 'string', description: 'Project name, id, identifier or slug.' },
          id: { type: 'string', description: 'One update.' },
          limit: { type: 'number', description: 'Max updates to return.' },
        },
        required: ['type'],
      },
      mutates: false,
    },
    {
      name: 'linear_get_project',
      upstreamName: 'get_project',
      description: 'Read one project, optionally with its milestones, members and resources.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Project name, id, identifier or slug.' },
          includeMilestones: { type: 'boolean' },
          includeMembers: { type: 'boolean' },
          includeResources: { type: 'boolean', description: 'Documents, links, attachments.' },
        },
        required: ['query'],
      },
      mutates: false,
    },
    {
      name: 'linear_list_milestones',
      upstreamName: 'list_milestones',
      description: 'List the milestones of a project.',
      inputSchema: {
        type: 'object',
        properties: { project: { type: 'string', description: 'Project name, id or identifier.' } },
        required: ['project'],
      },
      mutates: false,
    },
    {
      name: 'linear_get_milestone',
      upstreamName: 'get_milestone',
      description: 'Read one milestone of a project.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name, id or identifier.' },
          query: { type: 'string', description: 'Milestone name or id.' },
        },
        required: ['project', 'query'],
      },
      mutates: false,
    },
    {
      name: 'linear_list_cycles',
      upstreamName: 'list_cycles',
      description: "List a team's cycles, or only the current, previous or next one.",
      inputSchema: {
        type: 'object',
        properties: {
          teamId: { type: 'string', description: 'Team name, key or id.' },
          type: { type: 'string', enum: ['current', 'previous', 'next'] },
        },
        required: ['teamId'],
      },
      mutates: false,
    },
    {
      name: 'linear_list_issue_labels',
      upstreamName: 'list_issue_labels',
      description: 'List issue labels, in the workspace or one team.',
      inputSchema: {
        type: 'object',
        properties: {
          ...teamProp,
          name: { type: 'string', description: 'Filter by name.' },
          limit: { type: 'number' },
          cursor: { type: 'string', description: 'From the previous page, when hasNextPage.' },
        },
      },
      mutates: false,
    },
    {
      name: 'linear_list_users',
      upstreamName: 'list_users',
      description: 'List people in the workspace or a team, or find one by name or email.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Part of a name or email.' },
          ...teamProp,
          limit: { type: 'number' },
          cursor: { type: 'string', description: 'From the previous page, when hasNextPage.' },
        },
      },
      mutates: false,
    },
    {
      name: 'linear_list_comments',
      upstreamName: 'list_comments',
      description:
        'Read the comments on an issue, project, document or milestone. Give exactly one.',
      inputSchema: {
        type: 'object',
        properties: {
          issueId: { type: 'string', description: 'Issue identifier, e.g. "ENG-123".' },
          projectId: { type: 'string', description: 'Project name, id or identifier.' },
          documentId: { type: 'string', description: 'Document id or slug.' },
          milestoneId: { type: 'string', description: 'Milestone id.' },
          limit: { type: 'number' },
          cursor: { type: 'string', description: 'From the previous page, when hasNextPage.' },
        },
      },
      mutates: false,
    },
    {
      name: 'linear_list_initiatives',
      upstreamName: 'list_initiatives',
      description: 'List or search initiatives, optionally with their projects.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Words in the initiative name.' },
          status: { type: 'string', description: 'e.g. "Active".' },
          owner: { type: 'string', description: 'Name, email, id or "me".' },
          includeProjects: { type: 'boolean' },
          includeArchived: { type: 'boolean' },
          ...pageProps,
        },
      },
      mutates: false,
    },
    {
      name: 'linear_get_initiative',
      upstreamName: 'get_initiative',
      description: 'Read one initiative, optionally with its projects and sub-initiatives.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Initiative name, id, identifier or slug.' },
          includeProjects: { type: 'boolean' },
          includeSubInitiatives: { type: 'boolean' },
        },
        required: ['query'],
      },
      mutates: false,
    },
    {
      name: 'linear_list_project_labels',
      upstreamName: 'list_project_labels',
      description: 'List project labels, in the workspace or one team.',
      inputSchema: {
        type: 'object',
        properties: {
          ...teamProp,
          name: { type: 'string', description: 'Filter by name.' },
          ...pageProps,
        },
      },
      mutates: false,
    },
    {
      name: 'linear_list_templates',
      upstreamName: 'list_templates',
      description: 'List issue, project and document templates, for a team or the workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          ...teamProp,
          type: { type: 'string', enum: ['issue', 'project', 'document'] },
        },
      },
      mutates: false,
    },
    {
      name: 'linear_get_template',
      upstreamName: 'get_template',
      description: 'Read a template: what it fills in, and its sub-issues.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Template name or id.' } },
        required: ['id'],
      },
      mutates: false,
    },
    {
      name: 'linear_get_attachment',
      upstreamName: 'get_attachment',
      description:
        "Read a file or link attached to an issue (an id from the issue's attachments). " +
        'format "url" gives the title and a download address instead of the content.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: "Attachment id from get_issue's attachments." },
          format: { type: 'string', enum: ['content', 'url'] },
        },
        required: ['id'],
      },
      mutates: false,
    },
    {
      name: 'linear_create_issue',
      upstreamName: 'save_issue',
      description:
        'Create an issue in a team, optionally already assigned, in a status, project, ' +
        'milestone or cycle, with labels, and linked to the issues it blocks or is blocked by.',
      mutates: true,
      destructive: false,
      inputSchema: {
        type: 'object',
        properties: {
          ...teamProp,
          title: { type: 'string', description: 'Issue title.' },
          description: { type: 'string', description: 'Markdown body.' },
          priority: { type: 'number', description: '0=None,1=Urgent,2=High,3=Medium,4=Low.' },
          assignee: { type: 'string', description: 'Name, email, id or "me".' },
          state: { type: 'string', description: 'Status name (e.g. "Todo"), type or id.' },
          project: { type: 'string', description: 'Project name, id or identifier.' },
          milestone: { type: 'string', description: 'Milestone of that project, name or id.' },
          cycle: { type: 'string', description: 'Cycle name, number or id.' },
          labels: ids('Label names or ids.'),
          parentId: { type: 'string', description: 'Parent issue, for a sub-issue.' },
          dueDate: { type: 'string', description: 'ISO date.' },
          estimate: { type: 'number', description: 'Estimate.' },
          blockedBy: ids('Issues that block this one.'),
          blocks: ids('Issues this one blocks.'),
          relatedTo: ids('Related issues.'),
          links: links('Links to attach, such as a Figma frame or a pull request.'),
          template: { type: 'string', description: 'Issue template name or id to start from.' },
        },
        required: ['team', 'title'],
      },
    },
    {
      name: 'linear_create_comment',
      upstreamName: 'save_comment',
      description:
        'Comment on an issue, project, initiative, document, milestone or project update ' +
        '(give exactly one), or reply in a thread with parentId.',
      mutates: true,
      destructive: false,
      inputSchema: {
        type: 'object',
        properties: {
          body: { type: 'string', description: 'Markdown comment body.' },
          issueId: { type: 'string', description: 'Issue identifier or id.' },
          projectId: { type: 'string', description: 'Project name, id or identifier.' },
          initiativeId: { type: 'string', description: 'Initiative name, id or identifier.' },
          documentId: { type: 'string', description: 'Document id or slug.' },
          milestoneId: { type: 'string', description: 'Milestone id (from list_milestones).' },
          statusUpdateId: { type: 'string', description: 'Project or initiative update id.' },
          parentId: { type: 'string', description: 'Comment to reply to.' },
        },
        required: ['body'],
      },
    },
    {
      name: 'linear_update_comment',
      upstreamName: 'save_comment',
      description: 'Rewrite a comment.',
      mutates: true,
      // Replaces the body.
      destructive: true,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Comment id (from list_comments).' },
          body: { type: 'string', description: 'The whole new body, Markdown.' },
        },
        required: ['id', 'body'],
      },
    },
    {
      name: 'linear_delete_comment',
      upstreamName: 'delete_comment',
      description:
        'Delete a comment. The first comment of a thread on a description cannot be ' +
        'deleted; delete its replies instead.',
      mutates: true,
      destructive: true,
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Comment id (from list_comments).' } },
        required: ['id'],
      },
    },
    {
      name: 'linear_update_issue',
      upstreamName: 'save_issue',
      description:
        'Change an existing issue: status (state), assignee, priority, title, description, ' +
        'labels, project, milestone (moves it into a milestone of its project), cycle, ' +
        'parent, dates, estimate, its links to other issues ("blocked by", "blocks", ' +
        '"related", "duplicate of") or attached links. Pass only what changes; null clears a ' +
        'field.',
      mutates: true,
      // Replaces the description, clears fields, and removes labels and links.
      destructive: true,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Issue identifier (e.g. "ENG-123") or id.' },
          state: { type: 'string', description: 'Status name (e.g. "In Review"), type or id.' },
          assignee: nullable('string', 'Name, email, id or "me"; null to unassign.'),
          priority: { type: 'number', description: '0=None,1=Urgent,2=High,3=Medium,4=Low.' },
          title: { type: 'string' },
          description: { type: 'string', description: 'The whole new description, Markdown.' },
          patch,
          addLabels: ids('Label names or ids to add.'),
          removeLabels: ids('Label names or ids to remove.'),
          blockedBy: ids('Issues that block this one. Adds; existing links stay.'),
          blocks: ids('Issues this one blocks. Adds; existing links stay.'),
          relatedTo: ids('Related issues. Adds; existing links stay.'),
          removeBlockedBy: ids('Issues to remove as blockers of this one.'),
          removeBlocks: ids('Issues this one should stop blocking.'),
          removeRelatedTo: ids('Related issues to unlink.'),
          project: nullable('string', 'Project name, id or identifier; null to remove.'),
          cycle: nullable('string', 'Cycle name, number or id; null to remove.'),
          milestone: {
            type: 'string',
            description: "Milestone to move it into, name or id, in the issue's project.",
          },
          duplicateOf: nullable('string', 'The issue this duplicates; null to remove.'),
          links: links('Links to attach. Existing links stay.'),
          parentId: nullable('string', 'Parent issue; null to remove.'),
          dueDate: nullable('string', 'ISO date; null to remove.'),
          estimate: nullable('number', 'Estimate; null to clear.'),
        },
        required: ['id'],
      },
    },
    {
      name: 'linear_create_status_update',
      upstreamName: 'save_status_update',
      description:
        'Post a status update on a project (type "project") or initiative, with its health.',
      mutates: true,
      destructive: false,
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['project', 'initiative'] },
          project: { type: 'string', description: 'Project name, id, identifier or slug.' },
          initiative: { type: 'string', description: 'Initiative, for type "initiative".' },
          body: { type: 'string', description: 'The update, in Markdown.' },
          health: { type: 'string', enum: ['onTrack', 'atRisk', 'offTrack'] },
        },
        required: ['type', 'body'],
      },
    },
    {
      name: 'linear_update_status_update',
      upstreamName: 'save_status_update',
      description: 'Change a posted project or initiative update: its text or health.',
      mutates: true,
      // Replaces the body.
      destructive: true,
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['project', 'initiative'] },
          id: { type: 'string', description: 'Update id (from get_status_updates).' },
          body: { type: 'string', description: 'The whole new text, Markdown.' },
          health: { type: 'string', enum: ['onTrack', 'atRisk', 'offTrack'] },
        },
        required: ['type', 'id'],
      },
    },
    {
      name: 'linear_delete_status_update',
      upstreamName: 'delete_status_update',
      description: 'Delete (archive) a project or initiative update.',
      mutates: true,
      destructive: true,
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['project', 'initiative'] },
          id: { type: 'string', description: 'Update id (from get_status_updates).' },
        },
        required: ['type', 'id'],
      },
    },
    {
      name: 'linear_create_document',
      upstreamName: 'save_document',
      description:
        'Create a document. Give exactly one place for it: a project, issue, team or ' +
        'initiative, or parentDocument to make it a page under another document.',
      mutates: true,
      destructive: false,
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          content: { type: 'string', description: 'Markdown.' },
          project: { type: 'string', description: 'Project name, id, identifier or slug.' },
          issue: { type: 'string', description: 'Issue identifier.' },
          team: { type: 'string', description: 'Team name or id.' },
          initiative: { type: 'string', description: 'Initiative name, id or slug.' },
          parentDocument: { type: 'string', description: 'Document to put this page under.' },
        },
        required: ['title'],
      },
    },
    {
      name: 'linear_update_document',
      upstreamName: 'save_document',
      description:
        'Change a document: its title, the whole content, or parts of it with patch, or ' +
        'move it to another project or under another document.',
      mutates: true,
      // Replaces content.
      destructive: true,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Document id or slug.' },
          title: { type: 'string' },
          content: { type: 'string', description: 'The whole new content, Markdown.' },
          patch,
          project: { type: 'string', description: 'Project to move it to.' },
          parentDocument: nullable('string', 'Document to move it under; null to the top.'),
        },
        required: ['id'],
      },
    },
    {
      name: 'linear_create_milestone',
      upstreamName: 'save_milestone',
      description: 'Add a milestone to a project.',
      mutates: true,
      destructive: false,
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name, id or identifier.' },
          name: { type: 'string' },
          description: { type: 'string' },
          targetDate: { type: 'string', description: 'ISO date.' },
        },
        required: ['project', 'name'],
      },
    },
    {
      name: 'linear_update_milestone',
      upstreamName: 'save_milestone',
      description: 'Change a milestone of a project: name, description or target date.',
      mutates: true,
      // Replaces the description, and can clear the target date.
      destructive: true,
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name, id or identifier.' },
          id: { type: 'string', description: 'Milestone name or id.' },
          name: { type: 'string' },
          description: { type: 'string', description: 'The whole new description.' },
          targetDate: nullable('string', 'ISO date; null to remove.'),
        },
        required: ['project', 'id'],
      },
    },
    {
      name: 'linear_create_project',
      upstreamName: 'save_project',
      description: 'Create a project for one or more teams.',
      mutates: true,
      destructive: false,
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          addTeams: ids('Teams, by name or id. At least one.'),
          summary: { type: 'string', description: 'One line, up to 255 characters.' },
          description: { type: 'string', description: 'Markdown.' },
          lead: { type: 'string', description: 'Name, email, id or "me".' },
          state: { type: 'string', description: 'Project status, e.g. "Planned".' },
          priority: { type: 'number', description: '0=None,1=Urgent,2=High,3=Medium,4=Low.' },
          startDate: { type: 'string', description: 'ISO date.' },
          targetDate: { type: 'string', description: 'ISO date.' },
          labels: ids('Project label names or ids.'),
          addInitiatives: ids('Initiatives it belongs to.'),
          links: links('Links to add.'),
          template: { type: 'string', description: 'Project template name or id to start from.' },
        },
        required: ['name', 'addTeams'],
      },
    },
    {
      name: 'linear_update_project',
      upstreamName: 'save_project',
      description:
        'Change a project: name, summary, description, status, priority, lead, dates, its ' +
        'teams, labels or initiatives, or add links. Pass only what changes; null clears a ' +
        'field.',
      mutates: true,
      // Replaces the description, clears fields, and removes teams.
      destructive: true,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Project name, id, identifier or slug.' },
          name: { type: 'string' },
          summary: { type: 'string' },
          description: { type: 'string', description: 'The whole new description, Markdown.' },
          patch,
          state: { type: 'string', description: 'Project status, e.g. "In Progress".' },
          priority: { type: 'number', description: '0=None,1=Urgent,2=High,3=Medium,4=Low.' },
          lead: nullable('string', 'Name, email, id or "me"; null to remove.'),
          startDate: nullable('string', 'ISO date; null to remove.'),
          targetDate: nullable('string', 'ISO date; null to remove.'),
          addTeams: ids('Teams to add.'),
          removeTeams: ids('Teams to remove.'),
          labels: ids('The whole new set of project labels.'),
          addInitiatives: ids('Initiatives to add it to.'),
          removeInitiatives: ids('Initiatives to take it out of.'),
          links: links('Links to add. Existing links stay.'),
        },
        required: ['id'],
      },
    },
    {
      name: 'linear_create_issue_label',
      upstreamName: 'save_issue_label',
      description: 'Create an issue label, for the workspace or one team.',
      mutates: true,
      destructive: false,
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          color: { type: 'string', description: 'Hex color, e.g. "#4ea7fc".' },
          description: { type: 'string' },
          teamId: { type: 'string', description: 'Team id. Leave out for a workspace label.' },
          parent: { type: 'string', description: 'Label group to put it in, name or id.' },
        },
        required: ['name'],
      },
    },
    {
      name: 'linear_update_issue_label',
      upstreamName: 'save_issue_label',
      description: 'Change an issue label: its name, color, description or group.',
      mutates: true,
      // Renames the label on every issue that has it.
      destructive: true,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Label name or id.' },
          name: { type: 'string' },
          color: { type: 'string', description: 'Hex color.' },
          description: nullable('string', 'Null to clear.'),
          parent: nullable('string', 'Label group, name or id; null to take it out.'),
          teamId: { type: 'string', description: 'Team id, when two teams share the name.' },
        },
        required: ['id'],
      },
    },
    {
      name: 'linear_create_initiative',
      upstreamName: 'save_initiative',
      description: 'Create an initiative.',
      mutates: true,
      destructive: false,
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          summary: { type: 'string', description: 'One line, up to 255 characters.' },
          description: { type: 'string', description: 'Markdown.' },
          owner: { type: 'string', description: 'Name, email, id or "me".' },
          status: { type: 'string', description: 'Planned, Active, Completed...' },
          targetDate: { type: 'string', description: 'ISO date.' },
          parentInitiatives: ids('Initiatives to put it under.'),
        },
        required: ['name'],
      },
    },
    {
      name: 'linear_update_initiative',
      upstreamName: 'save_initiative',
      description:
        'Change an initiative: name, summary, description, status, owner or target date. ' +
        'Add projects to it with linear_update_project.',
      mutates: true,
      // Replaces the description and clears fields.
      destructive: true,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Initiative name, id, identifier or slug.' },
          name: { type: 'string' },
          summary: { type: 'string' },
          description: { type: 'string', description: 'The whole new description, Markdown.' },
          patch,
          status: { type: 'string' },
          owner: nullable('string', 'Name, email, id or "me"; null to remove.'),
          targetDate: nullable('string', 'ISO date; null to remove.'),
          parentInitiatives: ids('Initiatives to put it under. Existing parents stay.'),
        },
        required: ['id'],
      },
    },
    {
      name: 'linear_delete_attachment',
      upstreamName: 'delete_attachment',
      description: "Remove a link or file from an issue's resources. Linear keeps the stored file.",
      mutates: true,
      destructive: true,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: "Attachment id from get_issue's attachments." },
        },
        required: ['id'],
      },
    },
  ],
});

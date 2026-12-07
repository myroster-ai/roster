/** Tasks: finding, reading, creating, changing, moving and deleting them, their tags, dependencies, links and attachments. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';
import { closed, date, open, people, strings, taskId, workspaceId } from '../schema';

export const tasksTools: ConnectorToolSpec[] = [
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
    mutates: false,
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
    mutates: false,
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
    mutates: false,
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
    name: 'clickup_delete_task',
    description: 'Delete a task. It cannot be brought back through Roster.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        task_id: {
          type: 'string',
          description: "Task ID to delete (supports custom IDs like 'DEV-1234')",
        },
        workspace_id: workspaceId,
      },
      ['task_id'],
    ),
  },
  {
    name: 'clickup_move_task',
    description: "Move a task to another home list. Find the list's ID with clickup_get_list.",
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        task_id: {
          type: 'string',
          description: 'ID of the task to move.',
        },
        list_id: {
          type: 'string',
          description: 'Numeric ID of the destination list.',
        },
        workspace_id: workspaceId,
      },
      ['task_id', 'list_id'],
    ),
  },
  {
    name: 'clickup_add_task_to_list',
    description:
      'Also show a task in another list, keeping its home list. Needs the Tasks in Multiple Lists ClickApp.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        task_id: {
          type: 'string',
          description: 'ID of the task to add.',
        },
        list_id: {
          type: 'string',
          description: 'Numeric ID of the additional list to add the task to.',
        },
        workspace_id: workspaceId,
      },
      ['task_id', 'list_id'],
    ),
  },
  {
    name: 'clickup_remove_task_from_list',
    description: 'Take a task out of an extra list (not its home list).',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        task_id: {
          type: 'string',
          description: 'ID of the task to remove from the additional list.',
        },
        list_id: {
          type: 'string',
          description: 'Numeric ID of the additional list to remove the task from.',
        },
        workspace_id: workspaceId,
      },
      ['task_id', 'list_id'],
    ),
  },
  {
    name: 'clickup_merge_tasks',
    description: 'Merge tasks into one. The target keeps going; the source tasks are used up.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        task_id: {
          type: 'string',
          description: 'ID of the target/destination task that will survive the merge.',
        },
        source_task_ids: {
          minItems: 1,
          type: 'array',
          items: {
            type: 'string',
          },
          description: 'Array of task IDs to merge into the target task.',
        },
        workspace_id: workspaceId,
      },
      ['task_id', 'source_task_ids'],
    ),
  },
  {
    name: 'clickup_add_tag_to_task',
    description:
      'Add an existing tag to a task. Create the tag first with clickup_create_space_tag.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        task_id: {
          type: 'string',
          description: 'ID of task.',
        },
        tag_name: {
          type: 'string',
          description: 'Name of the tag to add to the task.',
        },
        workspace_id: workspaceId,
      },
      ['task_id', 'tag_name'],
    ),
  },
  {
    name: 'clickup_remove_tag_from_task',
    description: 'Take a tag off a task. The tag stays in the space.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        task_id: {
          type: 'string',
          description: 'ID of task.',
        },
        tag_name: {
          type: 'string',
          description: 'Name of the tag to remove from the task.',
        },
        workspace_id: workspaceId,
      },
      ['task_id', 'tag_name'],
    ),
  },
  {
    name: 'clickup_add_task_dependency',
    description:
      'Make one task wait on another: "waiting_on" when task_id cannot start until depends_on is done, "blocking" the other way round.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        task_id: {
          type: 'string',
          description: 'ID of the task to set the dependency on.',
        },
        depends_on: {
          type: 'string',
          description: 'ID of the task that task_id depends on or is blocking.',
        },
        type: {
          type: 'string',
          enum: ['waiting_on', 'blocking'],
          description: "Type of dependency to add: 'waiting_on' or 'blocking'.",
        },
        workspace_id: workspaceId,
      },
      ['task_id', 'depends_on', 'type'],
    ),
  },
  {
    name: 'clickup_remove_task_dependency',
    description: 'Remove a dependency between two tasks.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        task_id: {
          type: 'string',
          description: 'ID of the task to remove the dependency from.',
        },
        depends_on: {
          type: 'string',
          description: 'ID of the task that was in the dependency relationship.',
        },
        type: {
          type: 'string',
          enum: ['waiting_on', 'blocking'],
          description: "Type of dependency to remove: 'waiting_on' or 'blocking'.",
        },
        workspace_id: workspaceId,
      },
      ['task_id', 'depends_on', 'type'],
    ),
  },
  {
    name: 'clickup_add_task_link',
    description: 'Link two related tasks, without one blocking the other.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        task_id: {
          type: 'string',
          description: 'ID of the task to link from.',
        },
        links_to: {
          type: 'string',
          description: 'ID of the task to link to.',
        },
        workspace_id: workspaceId,
      },
      ['task_id', 'links_to'],
    ),
  },
  {
    name: 'clickup_remove_task_link',
    description: 'Remove a link between two tasks.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        task_id: {
          type: 'string',
          description: 'ID of the task to remove the link from.',
        },
        links_to: {
          type: 'string',
          description: 'ID of the task that was linked to.',
        },
        workspace_id: workspaceId,
      },
      ['task_id', 'links_to'],
    ),
  },
  {
    name: 'clickup_attach_task_file',
    description:
      'Attach a file to a task, from a public http(s) URL or as base64 (small files only). For a local file of any size use clickup_request_attachment_upload.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        task_id: {
          type: 'string',
          description: "Task ID (supports custom IDs like 'DEV-1234')",
        },
        file_name: {
          type: 'string',
          description: 'Name of the file to be attached (include the extension).',
        },
        file_data: {
          type: 'string',
          description: 'Base64-encoded content of the file (without the data URL prefix).',
        },
        file_url: {
          type: 'string',
          description: 'URL to download the file from (must start with http:// or https://).',
        },
        workspace_id: workspaceId,
      },
      ['task_id'],
    ),
  },
  {
    name: 'clickup_request_attachment_upload',
    description:
      'Get a short-lived upload address to attach a local file to a task, a chat channel or a thread. Give exactly one of task_id, channel_id or parent_message_id.',
    mutates: true,
    destructive: false,
    inputSchema: closed({
      task_id: {
        type: 'string',
        description: "Task to attach the file to (supports custom IDs like 'DEV-1234').",
      },
      channel_id: {
        type: 'string',
        description: 'Chat channel (or DM) whose next message or post will reference the file.',
      },
      parent_message_id: {
        type: 'string',
        description: 'Chat message whose thread the next reply referencing the file goes in.',
      },
      file_name: {
        type: 'string',
        description: 'Optional file name override (include the extension).',
      },
      workspace_id: workspaceId,
    }),
  },
  {
    name: 'clickup_download_task_attachment',
    description:
      'Get a short-lived download address for a task attachment (ids from clickup_get_task with include ["attachments"]).',
    inputSchema: open(
      {
        task_id: {
          type: 'string',
          description: "Task ID (supports custom IDs like 'DEV-1234')",
        },
        attachment_id: {
          type: 'string',
          description: 'Attachment ID.',
        },
        workspace_id: workspaceId,
      },
      ['task_id', 'attachment_id'],
    ),
    mutates: false,
  },
  {
    name: 'clickup_get_task_time_in_status',
    description: 'How long a task has spent in each status.',
    inputSchema: open(
      {
        task_id: {
          type: 'string',
          description: 'ID of task.',
        },
        workspace_id: workspaceId,
      },
      ['task_id'],
    ),
    mutates: false,
  },
  {
    name: 'clickup_get_bulk_tasks_time_in_status',
    description: 'How long each of up to 100 tasks has spent in each status.',
    inputSchema: open(
      {
        task_ids: {
          minItems: 1,
          maxItems: 100,
          type: 'array',
          items: {
            type: 'string',
          },
          description: 'Array of task IDs to get time in status for (1-100 tasks).',
        },
        workspace_id: workspaceId,
      },
      ['task_ids'],
    ),
    mutates: false,
  },
];

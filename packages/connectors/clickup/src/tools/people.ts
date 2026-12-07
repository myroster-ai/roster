/** People: who this account is, members, reminders and Personal Priorities. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';
import { closed, date, open, workspaceId } from '../schema';

export const peopleTools: ConnectorToolSpec[] = [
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
    mutates: false,
  },
  {
    name: 'clickup_get_user',
    description:
      'Who this account is, and the current date and time in its ClickUp timezone. Call it ' +
      'before turning "today" or "this week" into a date.',
    inputSchema: open({ workspace_id: workspaceId }),
    mutates: false,
  },
  {
    name: 'clickup_get_workspace_members',
    description: 'List everyone in the workspace.',
    inputSchema: open({ workspace_id: workspaceId }),
    mutates: false,
  },
  {
    name: 'clickup_resolve_assignees',
    description: 'Turn "me", emails, names or user IDs into ClickUp user IDs.',
    inputSchema: open(
      {
        assignees: {
          type: 'array',
          items: {
            type: 'string',
          },
          description:
            'Array of "me", emails, usernames, display names, user IDs, or AI agent names or IDs to resolve.',
        },
        workspace_id: workspaceId,
      },
      ['assignees'],
    ),
    mutates: false,
  },
  {
    name: 'clickup_search_reminders',
    description: "Find this account's reminders, by type, status or date.",
    inputSchema: open({
      due_date_status: {
        description: 'Filter reminders by due date status (TODO, LATER, DELETED)',
        type: 'string',
        enum: ['TODO', 'LATER', 'DELETED'],
      },
      reminder_type: {
        description:
          'Filter by type of reminder (ASSIGNED_COMMENT, UNANSWERED_MENTION, APPROVAL, SAVED, REMINDER)',
        type: 'string',
        enum: ['ASSIGNED_COMMENT', 'UNANSWERED_MENTION', 'APPROVAL', 'SAVED', 'REMINDER'],
      },
      is_overdue: {
        description: 'Filter to show only overdue reminders',
        type: 'boolean',
      },
      is_completed: {
        description: 'Filter to show only completed or incomplete reminders',
        type: 'boolean',
      },
      limit: {
        description: 'Maximum number of reminders to return per page (default: 25, max: 100)',
        type: 'number',
        minimum: 1,
        maximum: 100,
      },
      cursor: {
        description: 'Cursor for pagination.',
        type: 'string',
      },
      since: {
        description:
          "Filter reminders updated since this date in YYYY-MM-DD format or date-time in YYYY-MM-DD HH:MM format (e.g., '2025-01-01' or '2025-01-01 09:00').",
        type: 'string',
        pattern: '^\\d{4}-\\d{2}-\\d{2}( \\d{2}:\\d{2})?$',
      },
      workspace_id: workspaceId,
    }),
    mutates: false,
  },
  {
    name: 'clickup_create_reminder',
    description: 'Create a reminder for this account.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        title: {
          type: 'string',
          description: 'Title for the reminder.',
        },
        description: {
          description: 'Optional description with additional details for the reminder.',
          type: 'string',
        },
        due_date: {
          type: 'string',
          pattern: '^\\d{4}-\\d{2}-\\d{2}( \\d{2}:\\d{2})?$',
          description:
            "Due date in YYYY-MM-DD format or date-time in YYYY-MM-DD HH:MM format (e.g., '2025-12-31' or '2025-12-31 14:30').",
        },
        workspace_id: workspaceId,
      },
      ['title', 'due_date'],
    ),
  },
  {
    name: 'clickup_update_reminder',
    description: 'Change a reminder: title, description, due date, or done.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        reminder_id: {
          type: 'string',
          pattern: '^[0-9A-Za-z]{27}$',
          description: 'The unique identifier (KSUID) of the reminder to update.',
        },
        title: {
          description: 'New title for the reminder.',
          type: 'string',
        },
        description: {
          description: 'New description for the reminder.',
          type: 'string',
        },
        due_date: {
          description:
            "New due date in YYYY-MM-DD format or date-time in YYYY-MM-DD HH:MM format (e.g., '2025-12-31' or '2025-12-31 14:30').",
          type: 'string',
          pattern: '^\\d{4}-\\d{2}-\\d{2}( \\d{2}:\\d{2})?$',
        },
        is_completed: {
          description:
            'Set to true to mark the reminder as completed, false to mark as incomplete.',
          type: 'boolean',
        },
        workspace_id: workspaceId,
      },
      ['reminder_id'],
    ),
  },
  {
    name: 'clickup_get_personal_priorities',
    description: "Someone's Personal Priorities (LineUp), top first.",
    inputSchema: open({
      user_id: {
        description: 'Numeric ID of the user whose Personal Priorities to read.',
        type: 'string',
        pattern: '^\\d+$',
      },
      limit: {
        description: 'Maximum number of priorities to return (default: 50, max: 100).',
        type: 'integer',
        minimum: 1,
        maximum: 100,
      },
      cursor: {
        description: 'Pagination cursor: the next_cursor of the previous response.',
        type: 'string',
      },
      workspace_id: workspaceId,
    }),
    mutates: false,
  },
  {
    name: 'clickup_update_personal_priorities',
    description: "Add, move or remove tasks in someone's Personal Priorities (LineUp).",
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        user_id: {
          description: 'Numeric ID of the user whose Personal Priorities to change.',
          type: 'string',
          pattern: '^\\d+$',
        },
        operations: {
          minItems: 1,
          maxItems: 20,
          type: 'array',
          items: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                enum: ['add', 'move', 'remove'],
                description:
                  'add puts the task in the Personal Priorities, or moves it when it is already there and position is given.',
              },
              task_id: {
                type: 'string',
                minLength: 1,
                description: "Task ID (supports custom IDs like 'DEV-1234')",
              },
              position: {
                description:
                  '0-based position, 0 is the top; a position past the end means the bottom.',
                type: 'integer',
                minimum: 0,
              },
            },
            required: ['action', 'task_id'],
          },
          description: 'Changes to apply, in order.',
        },
        workspace_id: workspaceId,
      },
      ['operations'],
    ),
  },
];

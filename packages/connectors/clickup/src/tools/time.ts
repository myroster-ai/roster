/** Time tracking: the timer and time entries. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';
import { closed, open, workspaceId } from '../schema';

export const timeTools: ConnectorToolSpec[] = [
  {
    name: 'clickup_get_current_time_entry',
    description: 'The timer running now, if any.',
    inputSchema: open({ workspace_id: workspaceId }),
    mutates: false,
  },
  {
    name: 'clickup_get_time_entries',
    description:
      "Time entries, by task, dates, people or billable. Without assignee, only this account's own.",
    inputSchema: open({
      task_id: {
        type: 'string',
        description: "Task ID to scope entries to (supports custom IDs like 'DEV-1234').",
      },
      start_date: {
        type: 'string',
        pattern: '^\\d{4}-\\d{2}-\\d{2}( \\d{2}:\\d{2})?$',
        description: 'Start date in YYYY-MM-DD format or date-time in YYYY-MM-DD HH:MM format.',
      },
      end_date: {
        type: 'string',
        pattern: '^\\d{4}-\\d{2}-\\d{2}( \\d{2}:\\d{2})?$',
        description: 'End date in YYYY-MM-DD format or date-time in YYYY-MM-DD HH:MM format.',
      },
      assignee: {
        type: 'array',
        items: {
          type: 'string',
        },
        description: 'Filter by assignee user IDs.',
      },
      is_billable: {
        type: 'boolean',
        description: 'Filter by billable status.',
      },
      start_id: {
        type: 'string',
        pattern: '^\\d+$',
        description:
          'Continue a previous call: pass its next_start_id, with the same other filters, to get the entries older than that page.',
      },
      workspace_id: workspaceId,
    }),
    mutates: false,
  },
  {
    name: 'clickup_start_time_tracking',
    description: 'Start the timer on a task. Only one timer runs at a time.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        task_id: {
          type: 'string',
          description: "Task ID (supports custom IDs like 'DEV-1234')",
        },
        description: {
          type: 'string',
          description: 'Description for the time entry.',
        },
        billable: {
          type: 'boolean',
          description: 'Whether this time is billable.',
        },
        tags: {
          type: 'array',
          items: {
            type: 'string',
          },
          description: 'Array of tag names to assign to the time entry.',
        },
        workspace_id: workspaceId,
      },
      ['task_id'],
    ),
  },
  {
    name: 'clickup_stop_time_tracking',
    description: 'Stop the running timer.',
    mutates: true,
    destructive: false,
    inputSchema: closed({
      description: {
        type: 'string',
        description: 'Description to update or add to the time entry.',
      },
      tags: {
        type: 'array',
        items: {
          type: 'string',
        },
        description: 'Array of tag names to assign to the time entry.',
      },
      time_entry_id: {
        type: 'string',
        description:
          'Stop only this time entry: the call fails, stopping nothing, when another timer is running.',
      },
      workspace_id: workspaceId,
    }),
  },
  {
    name: 'clickup_add_time_entry',
    description: 'Log time on a task: start plus duration, or start plus end.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        task_id: {
          type: 'string',
          description: "Task ID (supports custom IDs like 'DEV-1234')",
        },
        start: {
          type: 'string',
          pattern: '^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$',
          description: "Start time in YYYY-MM-DD HH:MM format (e.g., '2025-01-15 09:30').",
        },
        duration: {
          type: 'string',
          description:
            "Duration of the time entry, in hours and/or minutes: '1.5h', '.5h', '90m', '1h 30m', '1h30m' or '1 hour 30 minutes'.",
        },
        end_time: {
          type: 'string',
          pattern: '^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$',
          description: "End time in YYYY-MM-DD HH:MM format (e.g., '2025-01-15 11:00').",
        },
        description: {
          type: 'string',
          description: 'Description for the time entry.',
        },
        billable: {
          type: 'boolean',
          description: 'Whether this time is billable.',
        },
        tags: {
          type: 'array',
          items: {
            type: 'string',
          },
          description: 'Array of tag names to assign to the time entry.',
        },
        workspace_id: workspaceId,
      },
      ['task_id', 'start'],
    ),
  },
];

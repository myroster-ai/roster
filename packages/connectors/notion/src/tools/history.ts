/** A page's history: what changed, how it looked, and restoring it. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';
import { closed, open } from '../schema';

export const historyTools: ConnectorToolSpec[] = [
  {
    name: 'notion_get_version_changes',
    upstreamName: 'notion-get-version-changes',
    description: 'What changed on a page or database between two times, and who changed it.',
    inputSchema: open(
      {
        page: {
          type: 'string',
          description:
            'The page or database to read: a page URL, database URL, data source (collection://) URL, or ID.',
        },
        start_time: {
          description:
            'Start of the time range, not included, as an ISO 8601 time with a time zone, such as "2026-10-10T18:05:02Z". Leave it out unless the user names a time; it defaults to 24 hours before end_time.',
          type: 'string',
        },
        end_time: {
          description:
            'End of the time range, included, as an ISO 8601 time with a time zone, such as "2026-10-10T18:05:02Z". Must be after start_time. Leave it out unless the user names a time; it defaults to now.',
          type: 'string',
        },
        authors: {
          description:
            "Only return records that these people or agents changed: user:// URLs or agent URLs. Each record's before and after still include everyone's edits in the range, and contributors lists everyone who edited it.",
          minItems: 1,
          maxItems: 100,
          type: 'array',
          items: {
            type: 'string',
          },
        },
        sources: {
          description:
            'Only return records changed through these, such as ["notion_ai", "custom_agent", "mcp"] for changes made by AI. Each record\'s before and after still include every edit in the range, and contributors lists everyone who edited it.',
          minItems: 1,
          maxItems: 4,
          type: 'array',
          items: {
            type: 'string',
            enum: ['notion_ai', 'custom_agent', 'mcp', 'database_automation'],
            description: 'One of: `notion_ai`, `custom_agent`, `mcp`, `database_automation`',
          },
        },
      },
      ['page'],
    ),
    mutates: false,
  },
  {
    name: 'notion_view_version',
    upstreamName: 'notion-view-version',
    description: 'Read a page or database as it was at a past time.',
    inputSchema: open(
      {
        page: {
          type: 'string',
          description:
            'The page or database to read: a page URL, database URL, data source (collection://) URL, or ID.',
        },
        time: {
          type: 'string',
          description:
            'The moment to read, as an ISO 8601 time with a time zone offset. Convert the user\'s date and time in their own time zone, such as "2026-10-10T14:05:02-04:00" for 2:05 PM in New York. If the user names only a date, pick a time on that date in their time zone and tell them which.',
        },
        cursor: {
          description:
            "A database's next_cursor, to read its next rows. Pass the same page and time as the call that returned it.",
          type: 'string',
        },
      },
      ['page', 'time'],
    ),
    mutates: false,
  },
  {
    name: 'notion_restore_version',
    upstreamName: 'notion-restore-version',
    description:
      'Put a whole page or database back as it was at a past time, undoing every edit since.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        page: {
          type: 'string',
          description:
            'The page or database to restore: a page URL, database URL, or ID. Not a data source (collection://) URL.',
        },
        time: {
          type: 'string',
          description:
            'The past moment to restore to, as an ISO 8601 time with a time zone, such as "2026-10-10T18:05:02Z". The page keeps every edit made at or before it. To remove a change, use the last_edit_time of the change before it, not the change\'s own first_edit_time.',
        },
        include_inline_databases: {
          description:
            'For a page only: also restore the databases inside the page. Defaults to false. If the page has databases and the user did not say whether to restore them, ask first.',
          type: 'boolean',
        },
        database_options: {
          description:
            'For a database only: which parts to restore. Leave it out to restore all of them.',
          type: 'object',
          properties: {
            properties: {
              description: "Restore the database's properties (its schema). Defaults to true.",
              type: 'boolean',
            },
            row_property_values: {
              description: "Restore each row's property values. Defaults to true.",
              type: 'boolean',
            },
            row_titles: {
              description: "Restore each row's title. Defaults to true.",
              type: 'boolean',
            },
          },
          additionalProperties: false,
        },
        user_confirmed: {
          description:
            'Set to true only after the user has seen what this restore will change and said yes. Without it, nothing is restored and the call returns what it would do.',
          type: 'boolean',
        },
      },
      ['page', 'time'],
    ),
  },
];

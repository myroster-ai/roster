/** Where tasks live: the workspace hierarchy, folders, lists, tags and custom fields. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';
import { closed, open, workspaceId } from '../schema';

export const structureTools: ConnectorToolSpec[] = [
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
    mutates: false,
  },
  {
    name: 'clickup_get_list',
    description: 'Read a list by ID or name: its ID, space and statuses.',
    inputSchema: open({
      list_id: { type: 'string', description: 'List ID.' },
      list_name: { type: 'string', description: 'List name, as shown in ClickUp.' },
      workspace_id: workspaceId,
    }),
    mutates: false,
  },
  {
    name: 'clickup_get_folder',
    description: 'Read a folder by ID or name, e.g. to get its ID.',
    inputSchema: open({
      folder_id: {
        description: 'ID of the folder to retrieve.',
        type: 'string',
      },
      folder_name: {
        description: 'Name of the folder to retrieve.',
        type: 'string',
      },
      space_id: {
        description: 'ID of the space containing the folder (required with folder_name).',
        type: 'string',
      },
      space_name: {
        description: 'Name of the space containing the folder (required with folder_name).',
        type: 'string',
      },
      workspace_id: workspaceId,
    }),
    mutates: false,
  },
  {
    name: 'clickup_get_list_location',
    description: 'The space and folders a list is in, with their names and links.',
    inputSchema: open(
      {
        list_id: {
          type: 'string',
          minLength: 1,
          description: 'ID of the list.',
        },
        space_id: {
          description: 'ID of the space that contains the list, when known.',
          type: 'string',
          minLength: 1,
        },
        workspace_id: workspaceId,
      },
      ['list_id'],
    ),
    mutates: false,
  },
  {
    name: 'clickup_get_custom_fields',
    description:
      'Custom field definitions of a list, folder, space or the workspace: ids, types and options.',
    inputSchema: open({
      list_id: {
        description: 'List ID.',
        type: 'string',
        minLength: 1,
      },
      folder_id: {
        description: 'Folder ID.',
        type: 'string',
        minLength: 1,
      },
      space_id: {
        description: 'Space ID.',
        type: 'string',
        minLength: 1,
      },
      include_workspace: {
        description: 'If true, returns workspace-level custom fields.',
        type: 'boolean',
      },
      workspace_id: workspaceId,
    }),
    mutates: false,
  },
  {
    name: 'clickup_create_folder',
    description: 'Create a folder in a space.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        name: {
          type: 'string',
          description: 'Name of the folder.',
        },
        space_id: {
          description: 'ID of the space to create the folder in (preferred).',
          type: 'string',
        },
        space_name: {
          description: 'Name of the space to create the folder in.',
          type: 'string',
        },
        workspace_id: workspaceId,
      },
      ['name'],
    ),
  },
  {
    name: 'clickup_update_folder',
    description: 'Rename a folder.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        folder_id: {
          type: 'string',
          description: 'ID of the folder to update.',
        },
        name: {
          description: 'New name for the folder.',
          type: 'string',
        },
        workspace_id: workspaceId,
      },
      ['folder_id'],
    ),
  },
  {
    name: 'clickup_create_list',
    description:
      'Create a list directly in a space. For a list in a folder use clickup_create_list_in_folder.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        name: {
          type: 'string',
          description: 'Name of the list.',
        },
        space_id: {
          description: 'ID of the space to create the list in.',
          type: 'string',
        },
        space_name: {
          description: 'Name of the space to create the list in.',
          type: 'string',
        },
        content: {
          description: 'Description or content of the list.',
          type: 'string',
        },
        due_date: {
          description: 'Due date in YYYY-MM-DD format or date-time in YYYY-MM-DD HH:MM format.',
          type: 'string',
          pattern: '^\\d{4}-\\d{2}-\\d{2}( \\d{2}:\\d{2})?$',
        },
        priority: {
          description: "Priority value: 'urgent', 'high', 'normal', or 'low'.",
          type: 'string',
          enum: ['urgent', 'high', 'normal', 'low'],
        },
        assignee: {
          description:
            'User to assign the list to: user ID, email, username, or "me" (resolved automatically).',
          type: ['number', 'string'],
        },
        status: {
          description: 'Status of the list.',
          type: 'string',
        },
        workspace_id: workspaceId,
      },
      ['name'],
    ),
  },
  {
    name: 'clickup_create_list_in_folder',
    description: 'Create a list in a folder.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        name: {
          type: 'string',
          description: 'Name of the list.',
        },
        folder_id: {
          type: 'string',
          description: 'ID of the folder to create the list in.',
        },
        content: {
          description: 'Description or content of the list.',
          type: 'string',
        },
        status: {
          description: 'Status of the list (uses folder default if not specified).',
          type: 'string',
        },
        workspace_id: workspaceId,
      },
      ['name', 'folder_id'],
    ),
  },
  {
    name: 'clickup_update_list',
    description: "Change a list's name, description or status.",
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        list_id: {
          type: 'string',
          description: 'ID of the list to update.',
        },
        name: {
          description: 'New name for the list.',
          type: 'string',
        },
        content: {
          description: 'New description or content for the list.',
          type: 'string',
        },
        status: {
          description: 'New status for the list.',
          type: 'string',
        },
        workspace_id: workspaceId,
      },
      ['list_id'],
    ),
  },
  {
    name: 'clickup_create_space_tag',
    description: 'Create a tag in a space, so tasks there can use it.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        space_id: {
          type: 'string',
          description: 'ID of the space to create the tag in.',
        },
        name: {
          type: 'string',
          minLength: 1,
          description: 'Name of the tag.',
        },
        tag_bg: {
          description: 'Tag color as #RRGGBB (e.g.',
          type: 'string',
          pattern: '^#[0-9a-fA-F]{6}$',
        },
        tag_fg: {
          description: 'Text color as #RRGGBB.',
          type: 'string',
          pattern: '^#[0-9a-fA-F]{6}$',
        },
        workspace_id: workspaceId,
      },
      ['space_id', 'name'],
    ),
  },
];

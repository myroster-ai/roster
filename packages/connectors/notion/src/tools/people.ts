/** Who this connection is, and the people, teams and groups in the workspace. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';
import { open } from '../schema';

export const peopleTools: ConnectorToolSpec[] = [
  {
    name: 'notion_get_users',
    upstreamName: 'notion-get-users',
    description:
      'List people in the workspace, or find one by name or email. user_id "self" is you.',
    inputSchema: open({
      query: { type: 'string', description: 'Name or email to filter by.' },
      user_id: { type: 'string', description: 'One user id, or "self".' },
    }),
    mutates: false,
  },
  {
    name: 'notion_get_teams',
    upstreamName: 'notion-get-teams',
    description: 'List the teamspaces in the workspace.',
    inputSchema: open({ query: { type: 'string', description: 'Filter by name.' } }),
    mutates: false,
  },
  {
    name: 'notion_get_self',
    upstreamName: 'notion-get-self',
    description: 'Who this connection is: the workspace and the person.',
    inputSchema: open({}),
    mutates: false,
  },
  {
    name: 'notion_get_groups',
    upstreamName: 'notion-get-groups',
    description: 'List the permission groups in the workspace.',
    inputSchema: open({
      query: {
        description:
          'Optional group name to search for (case-insensitive), or a group ID from a People property value (`space_permission_group-<id>` or the bare ID) to look up that group.',
        type: 'string',
        minLength: 1,
        maxLength: 100,
      },
    }),
    mutates: false,
  },
];

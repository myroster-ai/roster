/** Stacklist's own help topics, and the status of a background job. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';

export const helpTools: ConnectorToolSpec[] = [
  {
    name: 'stacklist_get_help',
    upstreamName: 'get_help',
    description:
      'Help using Stacklist: tools with examples, help articles, MCP prompts and support. A topic adds its how-to guide, where tool descriptions point.',
    inputSchema: {
      type: 'object',
      properties: {
        topic: {
          type: 'string',
          enum: [
            'getting-started',
            'stacks',
            'cards',
            'articles',
            'search',
            'ai',
            'profile',
            'workspaces',
            'persona',
            'surfaces',
            'integrations',
            'support',
          ],
          description: 'Omit for an overview.',
        },
      },
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_get_job',
    upstreamName: 'get_job',
    description:
      'Read a job a long AI tool started (it replied with a jobId). status: running (poll again in 2s), done (with result) or failed (with error).',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string', format: 'uuid' } },
      required: ['jobId'],
      additionalProperties: false,
    },
    mutates: false,
  },
];

/** Brand personas. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';

export const personasTools: ConnectorToolSpec[] = [
  {
    name: 'stacklist_list_persona_brands',
    upstreamName: 'list_persona_brands',
    description:
      'Where this user can use personas: the personal account (organizationId null) and each organization, with canEdit and its brands (workspaceId, name, domains, identityConfirmed, openCount). Call it when the user has several organizations or brands and named none, then ask "In which organization, and for which brand?"; never pick. brands []: none set up yet. Not listed: no paid Stacklist plan there.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    mutates: false,
  },
  {
    name: 'stacklist_get_persona',
    upstreamName: 'get_persona',
    description:
      'One brand\'s persona, writing, identity and canEdit; target "company": the company facts its brands share. Brand not named? Call list_persona_brands and ask "In which organization, and for which brand?"; never pick. Fields are { value, label, source, layer }: "stated" is the business\'s word; "inferred": a guess (say so); "unknown": never invent it. empty true: no persona yet; do not guess. More: get_help topic "persona".',
    inputSchema: {
      type: 'object',
      properties: {
        organizationId: {
          anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }],
          description: 'From list_persona_brands; null: the personal account.',
        },
        workspaceId: {
          type: 'string',
          format: 'uuid',
          description: 'The brand, from list_persona_brands.',
        },
        target: { type: 'string', enum: ['workspace', 'company'], default: 'workspace' },
      },
      required: ['organizationId', 'workspaceId'],
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_get_persona_job',
    upstreamName: 'get_persona_job',
    description:
      'Status of a persona generation job: queued, running, done or failed (error says why). Needs owner or admin rights. Brand not named? Call list_persona_brands and ask "In which organization, and for which brand?"; never pick.',
    inputSchema: {
      type: 'object',
      properties: {
        organizationId: {
          anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }],
          description: 'From list_persona_brands; null: the personal account.',
        },
        workspaceId: {
          type: 'string',
          format: 'uuid',
          description: 'The brand, from list_persona_brands.',
        },
        jobId: { type: 'string', format: 'uuid' },
      },
      required: ['organizationId', 'workspaceId', 'jobId'],
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_confirm_persona_identity',
    upstreamName: 'confirm_persona_identity',
    description:
      'Record that a brand is the user\'s business. First call changes nothing, returns who it is and a confirmToken; only after the user says yes, call again with confirm. Never confirm for the user. Brand not named? Call list_persona_brands and ask "In which organization, and for which brand?"; never pick.',
    inputSchema: {
      type: 'object',
      properties: {
        organizationId: {
          anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }],
          description: 'From list_persona_brands; null: the personal account.',
        },
        workspaceId: {
          type: 'string',
          format: 'uuid',
          description: 'The brand, from list_persona_brands.',
        },
        confirm: { type: 'string', maxLength: 200, description: "First call's confirmToken." },
      },
      required: ['organizationId', 'workspaceId'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: false,
  },
  {
    name: 'stacklist_generate_persona',
    upstreamName: 'generate_persona',
    description:
      'Generate a brand\'s persona; spends that kind\'s one generation per 7 days. First call changes nothing, returns a confirmToken; only after the user says yes, call again with confirm. Returns jobId for get_persona_job. Brand not named? Call list_persona_brands and ask "In which organization, and for which brand?"; never pick.',
    inputSchema: {
      type: 'object',
      properties: {
        organizationId: {
          anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }],
          description: 'From list_persona_brands; null: the personal account.',
        },
        workspaceId: {
          type: 'string',
          format: 'uuid',
          description: 'The brand, from list_persona_brands.',
        },
        kind: { type: 'string', enum: ['persona', 'writing'] },
        confirm: { type: 'string', maxLength: 200, description: "First call's confirmToken." },
      },
      required: ['organizationId', 'workspaceId', 'kind'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: true,
  },
  {
    name: 'stacklist_import_persona',
    upstreamName: 'import_persona',
    description:
      'Map the user\'s pasted answer to the persona page\'s prompt onto a brand\'s persona; keeps their own edits unless replace. replace true: first call returns a confirmToken; only after the user says yes, call again with confirm. Takes up to a minute. Brand not named? Call list_persona_brands and ask "In which organization, and for which brand?"; never pick. More: get_help topic "persona".',
    inputSchema: {
      type: 'object',
      properties: {
        organizationId: {
          anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }],
          description: 'From list_persona_brands; null: the personal account.',
        },
        workspaceId: {
          type: 'string',
          format: 'uuid',
          description: 'The brand, from list_persona_brands.',
        },
        text: { type: 'string', description: "The user's paste, unchanged." },
        replace: { type: 'boolean', default: false },
        confirm: { type: 'string', maxLength: 200, description: "First call's confirmToken." },
      },
      required: ['organizationId', 'workspaceId', 'text'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: true,
  },
  {
    name: 'stacklist_update_persona',
    upstreamName: 'update_persona',
    description:
      'Set one field of a brand\'s persona to what the user said (label "stated"). Brand not named? Call list_persona_brands and ask "In which organization, and for which brand?"; never pick. More: get_help topic "persona".',
    inputSchema: {
      type: 'object',
      properties: {
        organizationId: {
          anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }],
          description: 'From list_persona_brands; null: the personal account.',
        },
        workspaceId: {
          type: 'string',
          format: 'uuid',
          description: 'The brand, from list_persona_brands.',
        },
        target: {
          type: 'string',
          enum: ['workspace', 'company'],
          default: 'workspace',
          description: '"company" for legal_name, founders, history, hq',
        },
        kind: { type: 'string', enum: ['persona', 'writing'] },
        field: { type: 'string', minLength: 1, maxLength: 64, description: 'e.g. audience, voice' },
        value: {
          anyOf: [{ type: 'string' }, { type: 'array', items: {}, maxItems: 50 }],
          description: '"" or [] clears it.',
        },
      },
      required: ['organizationId', 'workspaceId', 'kind', 'field', 'value'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: true,
  },
];

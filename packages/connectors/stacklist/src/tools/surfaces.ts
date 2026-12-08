/** Pages (called surfaces in Stacklist's API): read, draft, publish. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';

export const surfacesTools: ConnectorToolSpec[] = [
  {
    name: 'stacklist_describe_surfaces',
    upstreamName: 'describe_surfaces',
    description:
      'The pages (surfaces) registry: what can exist on a page (called a surface in this API; a block-composed branded public page). No arguments: an index of templates and block types. `templateId`: that template and every block it can hold, in full; call it BEFORE creating or editing a surface. `block`: one block type. Not both. Anything not in the registry is a blocker on save. Template `hints` say what to write; never copy a hint verbatim into props. More: get_help topic "surfaces".',
    inputSchema: {
      type: 'object',
      properties: {
        templateId: { type: 'string', minLength: 1 },
        block: { type: 'string', minLength: 1 },
      },
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_list_surfaces',
    upstreamName: 'list_surfaces',
    description:
      'List the pages (called surfaces in this API) you own, or with workspaceId those of a workspace you belong to, oldest first: id, slug, status (draft or published), templateId, publishedAt, updatedAt, and feedSourceId (the podcast feed bound in the draft, or null). get_surface takes the id. If pagination.hasMore, call again with offset + limit.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', format: 'uuid' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_get_surface',
    upstreamName: 'get_surface',
    description:
      'Load a page (called a surface in this API) you own: the editable draft and its CURRENT diagnostics. "blocker" must be fixed before publish; "review" is publishable once the user has seen it; "info" (a content gap) never blocks publish. ALWAYS call this before editing for the current docVersion. Diagnostics: get_help topic "surfaces".',
    inputSchema: {
      type: 'object',
      properties: { surfaceId: { type: 'string', format: 'uuid' } },
      required: ['surfaceId'],
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_create_surface',
    upstreamName: 'create_surface',
    description:
      'Create a page (called a surface in this API) DRAFT from a template, seeded with its default blocks, with diagnostics. Call describe_surfaces with the templateId FIRST. Content gaps ("info") never block publishing, so never tell the user they have to fill everything in first; only "blocker" diagnostics do (UNVERIFIED_OWNERSHIP_CAPTURE: the user should verify their account email). Blog: bind article_feed.stackId; the newest article is featured (article_feed.featureLatest). There is no featured_article block. Flow: get_help topic "surfaces".',
    inputSchema: {
      type: 'object',
      properties: {
        slug: {
          type: 'string',
          minLength: 3,
          maxLength: 50,
          description: 'URL slug: letters, numbers, hyphens, underscores; unique per owner.',
        },
        workspaceId: {
          type: 'string',
          format: 'uuid',
          description: 'Owning workspace (you must be a member); omit for a personal surface.',
        },
        templateId: {
          type: 'string',
          minLength: 1,
          description:
            'Template id from describe_surfaces (default "podcast"). A blog binds ONE stack of the user\'s own articles, never a link stack.',
        },
        theme: {
          type: 'object',
          properties: {
            presetId: {
              type: 'string',
              minLength: 1,
              maxLength: 64,
              pattern: '^[a-z][a-z0-9_-]*$',
            },
            accent: { type: 'string', maxLength: 7, pattern: '^#[0-9a-fA-F]{6}$' },
          },
          required: ['presetId', 'accent'],
          additionalProperties: false,
          description: "Optional; defaults to the template's first preset.",
        },
      },
      required: ['slug'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: false,
  },
  {
    name: 'stacklist_update_surface_blocks',
    upstreamName: 'update_surface_blocks',
    description:
      'Apply block ops to a page (called a surface in this API) DRAFT. Use ONLY block types, props and placements from describe_surfaces. Everything written here is Stacky-authored (amber): a human must review it before publish and you can never confirm your own output. The draft saves even with blockers, returned so you can fix them; "info" diagnostics are content gaps, so do not tell the user they must fill everything in first. On CONFLICT, call get_surface for the current docVersion and re-apply. Ops: get_help topic "surfaces".',
    inputSchema: {
      type: 'object',
      properties: {
        surfaceId: { type: 'string', format: 'uuid' },
        ops: {
          type: 'array',
          items: {
            anyOf: [
              {
                type: 'object',
                properties: {
                  op: { type: 'string', const: 'add' },
                  block: {
                    type: 'object',
                    properties: {
                      id: { type: 'string', format: 'uuid' },
                      type: { type: 'string', minLength: 1 },
                      slot: { type: 'string', minLength: 1 },
                      props: { type: 'object', additionalProperties: {}, default: {} },
                    },
                    required: ['id', 'type'],
                    additionalProperties: false,
                  },
                  index: { type: 'integer', minimum: 0 },
                },
                required: ['op', 'block'],
                additionalProperties: false,
              },
              {
                type: 'object',
                properties: {
                  op: { type: 'string', const: 'remove' },
                  blockId: { type: 'string', format: 'uuid' },
                },
                required: ['op', 'blockId'],
                additionalProperties: false,
              },
              {
                type: 'object',
                properties: {
                  op: { type: 'string', const: 'reorder' },
                  blockId: { type: 'string', format: 'uuid' },
                  toIndex: { type: 'integer', minimum: 0 },
                },
                required: ['op', 'blockId', 'toIndex'],
                additionalProperties: false,
              },
              {
                type: 'object',
                properties: {
                  op: { type: 'string', const: 'set_props' },
                  blockId: { type: 'string', format: 'uuid' },
                  props: { type: 'object', additionalProperties: {} },
                },
                required: ['op', 'blockId', 'props'],
                additionalProperties: false,
              },
            ],
          },
          minItems: 1,
          maxItems: 50,
          description: 'Applied in order; add takes a NEW block.id you generate.',
        },
        expectedDocVersion: {
          type: 'integer',
          minimum: 1,
          description: 'docVersion from the last get_surface or mutation.',
        },
      },
      required: ['surfaceId', 'ops', 'expectedDocVersion'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: true,
  },
  {
    name: 'stacklist_publish_surface',
    upstreamName: 'publish_surface',
    description:
      'Publish a page (called a surface in this API): freeze the draft into a live public snapshot. REFUSES while any blocker remains, no override: fix blocks via update_surface_blocks, a podcast feed via connect_podcast_feed, an unverified account by asking the user to verify their account email. Content gaps ("info") never block, so never tell the user they have to fill everything in first. UNCONFIRMED_AMBER: show the listed blocks to the user and, only after they approve, call again with acknowledgeUnconfirmed set to exactly those ids (a receipt; you cannot confirm your own output).',
    inputSchema: {
      type: 'object',
      properties: {
        surfaceId: { type: 'string', format: 'uuid' },
        expectedDocVersion: {
          type: 'integer',
          minimum: 1,
          description: 'docVersion from the last get_surface or mutation.',
        },
        acknowledgeUnconfirmed: {
          type: 'array',
          items: { type: 'string', format: 'uuid' },
          maxItems: 100,
          description: 'Block ids from an UNCONFIRMED_AMBER refusal, once the user approved them.',
        },
      },
      required: ['surfaceId', 'expectedDocVersion'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: true,
  },
  {
    name: 'stacklist_connect_podcast_feed',
    upstreamName: 'connect_podcast_feed',
    description:
      'Bind a podcast RSS feed to a page\'s (surface\'s) podcast_hero. PODCAST PAGES ONLY: never offer it on another template. Pass the feed URL EXACTLY as the user gave it; never invent one. `title` adds a verified "Listen on Apple" link. More: get_help topic "surfaces".',
    inputSchema: {
      type: 'object',
      properties: {
        surfaceId: { type: 'string', format: 'uuid' },
        feedUrl: { type: 'string', format: 'uri', maxLength: 2048 },
        blockId: {
          type: 'string',
          format: 'uuid',
          description: 'podcast_hero to bind; defaults to the single hero.',
        },
        title: {
          type: 'string',
          minLength: 1,
          maxLength: 300,
          description: "The podcast's title.",
        },
        expectedDocVersion: {
          type: 'integer',
          minimum: 1,
          description: 'docVersion from the last get_surface or mutation.',
        },
      },
      required: ['surfaceId', 'feedUrl', 'expectedDocVersion'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: false,
  },
];

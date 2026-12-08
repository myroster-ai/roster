/** Articles: cards whose body is written in Stacklist. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';

export const articlesTools: ConnectorToolSpec[] = [
  {
    name: 'stacklist_create_article',
    upstreamName: 'create_article',
    description:
      'Create a long-form ARTICLE card: title, optional deck (subtitle) and a markdown body that repeats neither. For links use add_cards. It starts as a PRIVATE DRAFT; a Public stack (or a stack in a public collection) publishes it immediately. Leave stackIds empty to keep it a private draft. `## `/`### ` headings only. Full rules (markdown, back-dating): get_help topic "articles".',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 255 },
        deck: {
          type: 'string',
          maxLength: 2000,
          pattern: '^[^\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]*$',
          description: 'One or two sentences.',
        },
        markdown: { type: 'string', pattern: '\\S', maxLength: 100000 },
        stackIds: { type: 'array', items: { type: 'string', format: 'uuid' }, maxItems: 10 },
        workspaceId: {
          type: 'string',
          format: 'uuid',
          description: 'Defaults to your default workspace; you must be a member.',
        },
        published_at: {
          type: 'string',
          maxLength: 40,
          description:
            'Original date of an imported post: YYYY-MM-DD or ISO 8601 (UTC if no offset), not future. Only with stackIds that publish it. Older than 48 hours: no subscriber emails.',
        },
        keepPrivate: {
          type: 'boolean',
          description:
            'true: stays a private draft; refused if a stackIds stack is not private (or via a collection), and with published_at.',
        },
      },
      required: ['title', 'markdown'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: true,
  },
  {
    name: 'stacklist_update_article_body',
    upstreamName: 'update_article_body',
    description:
      'Edit the markdown body of an ARTICLE card (update_card edits title, deck, tags). On a PUBLISHED article every edit is live at once. First get_card_content mode "outline" for `version` and the headings; pass it as `expectedVersion` (refused if the article changed since: re-read and redo). Modes: "replace", "append", or "replace_section" (the section headed `section` and its subsections; `sectionIndex` when headings repeat). `## `/`### ` headings only. Section rules, #outset, link cards: get_help topic "articles".',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', format: 'uuid' },
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Body version from get_card_content.',
        },
        mode: { type: 'string', enum: ['replace', 'append', 'replace_section'] },
        markdown: {
          type: 'string',
          maxLength: 100000,
          description: 'The new markdown; "" deletes a section.',
        },
        section: {
          type: 'string',
          minLength: 1,
          description: 'replace_section: exact outline heading text, no # markers.',
        },
        sectionIndex: {
          type: 'integer',
          minimum: 0,
          description: 'replace_section: outline index when headings repeat.',
        },
      },
      required: ['cardId', 'expectedVersion', 'mode', 'markdown'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: true,
  },
  {
    name: 'stacklist_publish_article',
    upstreamName: 'publish_article',
    description:
      'Publish an ARTICLE card, making it PUBLIC: anyone with the link can read it and it becomes findable in search and by AI answer engines. After that, EVERY later edit through this server is live immediately. Only publish when the user asked for it; this server cannot unpublish. Pass `expectedVersion` (the version you reviewed); a body changed since publishes nothing (VERSION_MISMATCH): re-read, check, retry. `published_at` sets the original date, and on a published article corrects the date. More: get_help topic "articles".',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', format: 'uuid' },
        expectedVersion: {
          type: 'integer',
          exclusiveMinimum: 0,
          description: 'Body version you last read or wrote.',
        },
        published_at: {
          type: 'string',
          maxLength: 40,
          description:
            'Original publish date: YYYY-MM-DD or ISO 8601 (UTC if no offset), not future.',
        },
      },
      required: ['cardId'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: false,
  },
];

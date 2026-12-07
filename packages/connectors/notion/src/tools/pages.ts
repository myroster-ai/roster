/** Pages: search, read, create, change, move, duplicate, trash and restore, and folders. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';
import { closed, open, pageId, position } from '../schema';

export const pagesTools: ConnectorToolSpec[] = [
  {
    name: 'notion_search',
    upstreamName: 'notion-search',
    description:
      'Search pages and databases in the workspace, or look up a person by name or email ' +
      '(query_type "user").',
    inputSchema: open(
      {
        query: { type: 'string', description: 'Short, specific keywords, or a name or email.' },
        query_type: { type: 'string', enum: ['internal', 'user'] },
        page_url: { type: 'string', description: 'Only search under this page.' },
        teamspace_id: { type: 'string', description: 'Only search in this teamspace.' },
        page_size: { type: 'number', description: 'Max results.' },
      },
      ['query'],
    ),
    mutates: false,
  },
  {
    name: 'notion_fetch',
    upstreamName: 'notion-fetch',
    description:
      'Read a page, database or data source by URL or ID, as Notion-flavoured Markdown. ' +
      'Also reads Notion docs, e.g. id "notion://docs/notion-flavored-markdown-spec", which ' +
      'describes the Markdown that the create and update tools expect.',
    inputSchema: open(
      {
        id: { type: 'string', description: 'URL or ID of the page, database or data source.' },
        include_discussions: { type: 'boolean', description: 'Show comment threads.' },
      },
      ['id'],
    ),
    mutates: false,
  },
  {
    name: 'notion_create_pages',
    upstreamName: 'notion-create-pages',
    description:
      'Create one or more pages, each with properties (a title, or database columns) and ' +
      'Markdown content. Without a parent they are private pages.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        pages: {
          type: 'array',
          description: 'Pages to create: [{"properties": {"title": "…"}, "content": "Markdown…"}].',
          items: { type: 'object' },
        },
        parent: {
          type: 'object',
          description:
            'Where to create them: {"page_id": "…"}, {"data_source_id": "…"} or ' +
            '{"teamspace_id": "…"}.',
        },
        position,
      },
      ['pages'],
    ),
  },
  {
    name: 'notion_update_page',
    upstreamName: 'notion-update-page',
    description:
      'Change a page. command "update_properties" (with properties), "insert_content" ' +
      '(with content), "update_content" (with content_updates: [{old_str, new_str}]) or ' +
      '"replace_content" (with new_str).',
    mutates: true,
    // "replace_content" overwrites the page.
    destructive: true,
    inputSchema: closed(
      {
        page_id: pageId,
        command: {
          type: 'string',
          enum: [
            'update_properties',
            'update_content',
            'replace_content',
            'insert_content',
            'apply_template',
          ],
        },
        properties: { type: 'object', description: 'For update_properties.' },
        content: { type: 'string', description: 'Markdown, for insert_content.' },
        content_updates: {
          type: 'array',
          description: 'For update_content: [{"old_str": "…", "new_str": "…"}].',
          items: { type: 'object' },
        },
        new_str: { type: 'string', description: 'The whole new content, for replace_content.' },
        position,
        allow_deleting_content: {
          type: 'boolean',
          description:
            'Allow update_content or replace_content to delete child pages and databases. ' +
            'Leave unset: Notion then refuses and lists what would be deleted.',
        },
        template_id: { type: 'string', description: 'For apply_template.' },
        icon: { type: 'string', description: 'An emoji or image URL.' },
        cover: { type: 'string', description: 'An image URL.' },
      },
      ['page_id', 'command'],
    ),
  },
  {
    name: 'notion_list_private_pages',
    upstreamName: 'notion-list-private-pages',
    description: "List this person's private top-level pages and databases.",
    inputSchema: open({
      limit: {
        description: 'Maximum results to return (1-200).',
        type: 'number',
      },
      cursor: {
        description: 'Opaque pagination cursor from the previous response.',
        type: 'string',
      },
    }),
    mutates: false,
  },
  {
    name: 'notion_list_shared_pages',
    upstreamName: 'notion-list-shared-pages',
    description: 'List pages and databases shared directly with this person.',
    inputSchema: open({
      limit: {
        description: 'Maximum results to return (1-200).',
        type: 'number',
      },
      cursor: {
        description: 'Opaque pagination cursor from the previous response.',
        type: 'string',
      },
    }),
    mutates: false,
  },
  {
    name: 'notion_list_favorite_pages',
    upstreamName: 'notion-list-favorite-pages',
    description: "List this person's favorite pages, in sidebar order.",
    inputSchema: open({
      limit: {
        description: 'Maximum results to return (1-200).',
        type: 'number',
      },
      cursor: {
        description: 'Opaque pagination cursor from the previous response.',
        type: 'string',
      },
    }),
    mutates: false,
  },
  {
    name: 'notion_list_recent_pages',
    upstreamName: 'notion-list-recent-pages',
    description: 'List pages this person viewed recently.',
    inputSchema: open({
      limit: {
        description: 'Maximum results to return (1-200).',
        type: 'number',
      },
      cursor: {
        description: 'Opaque pagination cursor from the previous response.',
        type: 'string',
      },
    }),
    mutates: false,
  },
  {
    name: 'notion_list_page_backlinks',
    upstreamName: 'notion-list-page-backlinks',
    description: 'List the pages that link to or mention a page.',
    inputSchema: open(
      {
        page_id: {
          type: 'string',
          description: 'ID or URL of the page or database to find backlinks for.',
        },
        types: {
          description:
            'Only return these kinds of backlinks. page_mention is an inline @-mention in text, a title, or a caption; link_to_page is a link-to-page block; property_mention is a mention in a database property; comment_mention is a mention in a comment. Omit for all kinds.',
          maxItems: 4,
          type: 'array',
          items: {
            type: 'string',
            enum: ['page_mention', 'link_to_page', 'property_mention', 'comment_mention'],
            description:
              'One of: `page_mention`, `link_to_page`, `property_mention`, `comment_mention`',
          },
        },
        page_size: {
          description: 'Maximum backlinks to return (1-100; default 25).',
          type: 'integer',
          minimum: 1,
          maximum: 100,
        },
        cursor: {
          description: 'next_cursor from the previous call.',
          type: 'string',
        },
      },
      ['page_id'],
    ),
    mutates: false,
  },
  {
    name: 'notion_get_async_task',
    upstreamName: 'notion-get-async-task',
    description: 'Check a task a tool started in the background (allow_async).',
    inputSchema: open(
      {
        task_id: {
          type: 'string',
          minLength: 1,
          description:
            'The ID of the async task to retrieve, as returned in the async_task response of the tool that started it.',
        },
      },
      ['task_id'],
    ),
    mutates: false,
  },
  {
    name: 'notion_duplicate_page',
    upstreamName: 'notion-duplicate-page',
    description: 'Duplicate a page.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        page_id: {
          type: 'string',
          description: 'The page ID, with or without dashes, or a Notion page URL.',
        },
      },
      ['page_id'],
    ),
  },
  {
    name: 'notion_move_pages',
    upstreamName: 'notion-move-pages',
    description:
      'Move pages or databases under a new parent. Who can see them may change with the parent.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        page_or_database_ids: {
          description:
            'An array of up to 100 page or database IDs to move. IDs are v4 UUIDs and can be supplied with or without dashes (e.g. extracted from a <page> or <database> URL given by the "search" or "fetch" tool). Data Sources under Databases can\'t be moved individually.',
          minItems: 1,
          maxItems: 100,
          type: 'array',
          items: {
            type: 'string',
          },
        },
        new_parent: {
          description:
            'The new parent under which the pages will be moved. This can be a page, the workspace, a database, or a specific data source under a database when there are multiple. Moving pages to the workspace level adds them as private pages and should rarely be used.',
          anyOf: [
            {
              type: 'object',
              properties: {
                page_id: {
                  type: 'string',
                  description:
                    'The ID of the parent page (with or without dashes), for example, 195de9221179449fab8075a27c979105',
                },
                type: {
                  description: 'Always `page_id`',
                  type: 'string',
                  enum: ['page_id'],
                },
              },
              required: ['page_id'],
            },
            {
              type: 'object',
              properties: {
                database_id: {
                  type: 'string',
                  description:
                    'The ID of the parent database (with or without dashes), for example, 195de9221179449fab8075a27c979105',
                },
                type: {
                  description: 'Always `database_id`',
                  type: 'string',
                  enum: ['database_id'],
                },
              },
              required: ['database_id'],
            },
            {
              type: 'object',
              properties: {
                data_source_id: {
                  type: 'string',
                  description:
                    'The ID of the parent data source (collection), with or without dashes. For example, f336d0bc-b841-465b-8045-024475c079dd',
                },
                type: {
                  description: 'Always `data_source_id`',
                  type: 'string',
                  enum: ['data_source_id'],
                },
              },
              required: ['data_source_id'],
            },
            {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  enum: ['workspace'],
                  description: 'The parent type.',
                },
              },
              required: ['type'],
            },
          ],
        },
        missing_properties: {
          description:
            "Applies to moves into a data source. `add` (default) adds supported properties with values when you can edit the destination schema. `omit` skips adding properties, as does `add` without schema edit permission. Both modes carry supported values into compatible properties. Relations need a unique match by name and target data source, and both sides must be one-way. Moves don't copy unique IDs or verification values to a different property.",
          type: 'string',
          enum: ['add', 'omit'],
        },
      },
      ['page_or_database_ids', 'new_parent'],
    ),
  },
  {
    name: 'notion_delete_pages',
    upstreamName: 'notion-delete-pages',
    description:
      'Move pages (database rows included) to Trash. notion_restore_pages brings them back.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        page_ids: {
          description:
            'IDs of the pages to move to Trash, 1 to 20. Database rows are pages. Duplicate IDs are processed once.',
          minItems: 1,
          maxItems: 20,
          type: 'array',
          items: {
            type: 'string',
          },
        },
        user_confirmed: {
          description:
            'Set to true only after the user explicitly asked to delete these exact pages, or confirmed after you showed them the list. If omitted or false, nothing is trashed and the error lists what would be moved to Trash so you can confirm with the user.',
          type: 'boolean',
        },
      },
      ['page_ids'],
    ),
  },
  {
    name: 'notion_restore_pages',
    upstreamName: 'notion-restore-pages',
    description: 'Bring pages or databases back from Trash.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        page_ids: {
          description:
            'IDs of 1 to 20 pages or databases in Trash. Database rows are pages. Duplicate IDs are restored once.',
          minItems: 1,
          maxItems: 20,
          type: 'array',
          items: {
            type: 'string',
          },
        },
      },
      ['page_ids'],
    ),
  },
  {
    name: 'notion_update_page_favorites',
    upstreamName: 'notion-update-page-favorites',
    description: "Add pages to this person's favorites, or take them off.",
    mutates: true,
    // Takes pages off favorites too.
    destructive: true,
    inputSchema: closed(
      {
        page_urls: {
          description: 'Notion page or database URLs to favorite or unfavorite, in order.',
          minItems: 1,
          maxItems: 100,
          type: 'array',
          items: {
            type: 'string',
          },
        },
        favorited: {
          type: 'boolean',
          description: 'true to favorite these pages; false to unfavorite them.',
        },
        position: {
          description:
            'Where to put the pages, in input order: start, end, or after_page (right after another favorite). Moves pages that are already favorites. Only valid when favorited is true. Without it, new favorites go to the top and existing favorites stay where they are.',
          anyOf: [
            {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  enum: ['start'],
                  description: 'Always `start`',
                },
              },
              required: ['type'],
              additionalProperties: false,
            },
            {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  enum: ['end'],
                  description: 'Always `end`',
                },
              },
              required: ['type'],
              additionalProperties: false,
            },
            {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  enum: ['after_page'],
                  description: 'Always `after_page`',
                },
                page_url: {
                  type: 'string',
                  description: 'URL of a current favorite. The pages go right after it.',
                },
              },
              required: ['type', 'page_url'],
              additionalProperties: false,
            },
          ],
        },
      },
      ['page_urls', 'favorited'],
    ),
  },
  {
    name: 'notion_create_folder',
    upstreamName: 'notion-create-folder',
    description: 'Create an empty folder under a page or another folder.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        parent: {
          description: 'Where to create the Folder.',
          anyOf: [
            {
              type: 'object',
              properties: {
                page_id: {
                  type: 'string',
                  description: 'The ID of the page that will own the Folder.',
                },
              },
              required: ['page_id'],
              additionalProperties: false,
            },
            {
              type: 'object',
              properties: {
                folder_id: {
                  type: 'string',
                  description: 'The ID of the Folder that will contain the new Folder.',
                },
              },
              required: ['folder_id'],
              additionalProperties: false,
            },
          ],
        },
        title: {
          type: 'string',
          description: 'The title of the new Folder.',
        },
      },
      ['parent', 'title'],
    ),
  },
  {
    name: 'notion_update_folder',
    upstreamName: 'notion-update-folder',
    description: 'Change a folder: add or remove files, or rename it.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        folder_id: {
          type: 'string',
          description: 'The ID of the Folder to update.',
        },
        command: {
          type: 'string',
          enum: ['add_files', 'remove_files', 'add_subfolder'],
          description: 'The Folder update to apply.',
        },
        file_upload_ids: {
          description:
            'Required for add_files. One or more file upload IDs returned by the file upload tools.',
          minItems: 1,
          maxItems: 100,
          type: 'array',
          items: {
            type: 'string',
          },
        },
        file_urls: {
          description:
            "Required for remove_files. The exact file URLs shown in the Folder's latest fetch output.",
          minItems: 1,
          maxItems: 100,
          type: 'array',
          items: {
            type: 'string',
          },
        },
        title: {
          description: "Required for add_subfolder. The new Folder's title.",
          type: 'string',
        },
      },
      ['folder_id', 'command'],
    ),
  },
];

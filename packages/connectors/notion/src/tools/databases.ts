/** Databases: querying, creating and changing them and their views. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';
import { closed, open } from '../schema';

export const databasesTools: ConnectorToolSpec[] = [
  {
    name: 'notion_query_database',
    upstreamName: 'notion-query-data-sources',
    description:
      'Query rows of a database. Fetch the database first for its collection:// URL and ' +
      'columns. Everything goes inside `data`, e.g. {"data": {"mode": "rows", ' +
      '"data_source_url": "collection://…", "limit": 20}}, or SQL: {"data": ' +
      '{"data_source_urls": ["collection://…"], "query": "SELECT * FROM [collection://…] ' +
      'WHERE Status = ?", "params": ["Done"]}}.',
    inputSchema: open(
      { data: { type: 'object', description: 'The query: mode, data source URL(s), filters.' } },
      ['data'],
    ),
  },
  {
    name: 'notion_query_multiple_data_sources',
    upstreamName: 'notion-query-multiple-data-sources',
    description: 'Query several databases at once with read-only SQL (joins, unions, comparisons).',
    inputSchema: open(
      {
        query: {
          type: 'string',
          description:
            'Read-only SQLite query to execute against the data sources. Use a data source URL as the table name, e.g. SELECT * FROM "collection://..." WHERE .... Use only table and column names shown in the fetched `<sqlite-table>` definition; date properties use the expanded column names listed there, not the base name.',
        },
        data_source_urls: {
          description:
            'Notion data source URLs whose SQLite tables are available to the query; each data source is exposed as a table named by its URL. Obtain them from the fetch tool, in the format: collection://f336d0bc-b841-465b-8045-024475c079dd',
          minItems: 2,
          maxItems: 10,
          type: 'array',
          items: {
            type: 'string',
          },
        },
        params: {
          description:
            'Positional parameters bound to `?` placeholders in the query. Prefer parameterized queries over string interpolation. Use "__YES__" for checked checkboxes and "__NO__" for unchecked checkboxes.',
          maxItems: 100,
          type: 'array',
          items: {
            anyOf: [
              {
                type: 'string',
              },
              {
                type: 'number',
              },
              {
                type: 'boolean',
              },
              {
                type: 'null',
              },
            ],
          },
        },
        mode: {
          description: 'Optional SQL mode marker. This tool only supports SQL queries.',
          type: 'string',
          enum: ['sql'],
        },
      },
      ['query', 'data_source_urls'],
    ),
  },
  {
    name: 'notion_create_database',
    upstreamName: 'notion-create-database',
    description:
      'Create a database, with its columns as SQL DDL, or a ready-made tasks or projects database.',
    mutates: true,
    destructive: false,
    inputSchema: closed({
      parent: {
        description:
          'The parent under which to create the new database. If omitted, the database will be created as a private page at the workspace level.',
        type: 'object',
        properties: {
          page_id: {
            type: 'string',
            description: 'The ID of the parent page, with or without dashes.',
          },
          type: {
            description: 'Always `page_id`',
            type: 'string',
            enum: ['page_id'],
          },
        },
        required: ['page_id'],
      },
      title: {
        description: 'The title of the new database.',
        type: 'string',
      },
      description: {
        description: 'The description of the new database.',
        type: 'string',
      },
      is_inline: {
        description:
          "Set to true to create an inline database in the parent page's content. Requires parent.page_id. Defaults to false, which creates a full-page database.",
        type: 'boolean',
      },
      schema: {
        description:
          'SQL DDL CREATE TABLE statement defining the database schema. Cannot be combined with database_type. Column names must be double-quoted and type options use single quotes.',
        type: 'string',
      },
      database_type: {
        description:
          'Create a canonical typed database with Notion\'s required properties and metadata. Supported types: tasks, projects, skills. Example: <example>tasks</example>. Use title "Tasks" when needed.',
        type: 'string',
        enum: ['tasks', 'projects', 'skills'],
      },
    }),
  },
  {
    name: 'notion_update_data_source',
    upstreamName: 'notion-update-data-source',
    description:
      'Change a database: add, drop, rename or alter columns (SQL DDL), its title or description, or put it in Trash.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        data_source_id: {
          type: 'string',
          description:
            'The data source to update. Accepts a collection:// URI from <data-source> tags, a bare UUID, or a database ID (only if the database has a single data source).',
        },
        statements: {
          description:
            'Semicolon-separated SQL DDL statements to update the schema. Supports ADD COLUMN, DROP COLUMN, RENAME COLUMN, and ALTER COLUMN SET.',
          type: 'string',
        },
        title: {
          description: 'The new title of the data source.',
          type: 'string',
        },
        description: {
          description: 'The new description of the data source.',
          type: 'string',
        },
        is_inline: {
          description:
            'Whether the database should display inline (true) or as full page (false). Only applicable for single-source databases.',
          type: 'boolean',
        },
        in_trash: {
          description: 'Move data source to trash. Cannot be undone without Notion UI.',
          type: 'boolean',
        },
        page_layout: {
          description:
            'Replaces the data source\'s page layout. Refer to existing properties by name. See notion://docs/database-page-layouts. Example: <example>{"main":[{"type":"title","pinnedProperties":["Status","Owner"]},{"type":"editor"},{"type":"discussions"}],"sidebar":[{"type":"properties"}]}</example>.',
          type: 'object',
          properties: {
            main: {
              type: 'array',
              items: {
                anyOf: [
                  {
                    type: 'object',
                    properties: {
                      type: {
                        type: 'string',
                        enum: [
                          'cover',
                          'editor',
                          'discussions',
                          'relations',
                          'backlinks',
                          'page_sections',
                        ],
                        description: 'The module type.',
                      },
                    },
                    required: ['type'],
                    additionalProperties: false,
                  },
                  {
                    $ref: '#/$defs/pageLayoutPropertiesModule',
                  },
                  {
                    $ref: '#/$defs/pageLayoutPropertiesSectionsModule',
                  },
                  {
                    type: 'object',
                    properties: {
                      type: {
                        type: 'string',
                        enum: ['title'],
                        description: 'The module type.',
                      },
                      pinnedProperties: {
                        description: 'Property names to show under the title.',
                        type: 'array',
                        items: {
                          type: 'string',
                        },
                      },
                      propertyLabels: {
                        description: 'Whether pinned properties show their names.',
                        type: 'string',
                        enum: ['show', 'hide'],
                      },
                    },
                    required: ['type'],
                    additionalProperties: false,
                  },
                  {
                    $ref: '#/$defs/pageLayoutPropertyModule',
                  },
                  {
                    type: 'object',
                    properties: {
                      type: {
                        type: 'string',
                        enum: ['views'],
                        description: 'The module type.',
                      },
                      relation: {
                        type: 'string',
                        description:
                          'The name of a two-way relation property whose related pages show as a view.',
                      },
                    },
                    required: ['type', 'relation'],
                    additionalProperties: false,
                  },
                ],
              },
              description:
                'Main area modules in order. Include a title, an editor (unless the layout has a tab), and discussions. Discussions can go before or after the editor, but no other module can come after it.',
            },
            sidebar: {
              description:
                'Sidebar modules in order. Only properties and property modules are allowed.',
              type: 'array',
              items: {
                anyOf: [
                  {
                    $ref: '#/$defs/pageLayoutPropertiesModule',
                  },
                  {
                    $ref: '#/$defs/pageLayoutPropertiesSectionsModule',
                  },
                  {
                    $ref: '#/$defs/pageLayoutPropertyModule',
                  },
                ],
              },
            },
            tab: {
              description:
                'Puts page content in a tab next to database views. Omit for a simple layout.',
              type: 'object',
              properties: {
                id: {
                  description:
                    'The existing tab ID from fetch. Omit for a new tab. Starts with view_tab_.',
                  type: 'string',
                },
                modules: {
                  type: 'array',
                  items: {
                    anyOf: [
                      {
                        type: 'object',
                        properties: {
                          type: {
                            type: 'string',
                            enum: ['editor', 'discussions', 'relations'],
                            description: 'The module type.',
                          },
                        },
                        required: ['type'],
                        additionalProperties: false,
                      },
                      {
                        $ref: '#/$defs/pageLayoutPropertiesModule',
                      },
                      {
                        $ref: '#/$defs/pageLayoutPropertiesSectionsModule',
                      },
                      {
                        $ref: '#/$defs/pageLayoutPropertyModule',
                      },
                    ],
                  },
                  description:
                    'Tab modules in order. Must include an editor. Discussions can go before or after the editor, but no other module can come after it. Only properties, property modules, discussions, relations, and the editor are allowed.',
                },
              },
              required: ['modules'],
              additionalProperties: false,
            },
            format: {
              description: 'Page display options.',
              type: 'object',
              properties: {
                propertyIcons: {
                  description: 'Whether property icons show on the page.',
                  type: 'string',
                  enum: ['show', 'hide'],
                },
                pageFullWidth: {
                  description: 'Whether pages open at full width.',
                  type: 'boolean',
                },
              },
              additionalProperties: false,
            },
          },
          required: ['main'],
          additionalProperties: false,
        },
      },
      ['data_source_id'],
    ),
  },
  {
    name: 'notion_delete_databases',
    upstreamName: 'notion-delete-databases',
    description: 'Move databases to Trash. notion_restore_pages brings them back.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        database_ids: {
          description:
            'IDs of the databases to move to Trash, 1 to 20. Each must be a full-page or inline database that owns its data, not a linked view. Duplicate IDs are processed once.',
          minItems: 1,
          maxItems: 20,
          type: 'array',
          items: {
            type: 'string',
          },
        },
        user_confirmed: {
          description:
            'Set to true only after the user explicitly asked to delete these exact databases, or confirmed after you showed them the list. If omitted or false, nothing is trashed and the error lists what would be moved to Trash so you can confirm with the user.',
          type: 'boolean',
        },
      },
      ['database_ids'],
    ),
  },
  {
    name: 'notion_create_view',
    upstreamName: 'notion-create-view',
    description: 'Add a view (table, board, calendar and others) to a database.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        data_source_id: {
          type: 'string',
          description:
            'The data source (collection) ID. Accepts a collection:// URI from <data-source> tags or a bare UUID.',
        },
        name: {
          type: 'string',
          description: 'The name of the view.',
        },
        type: {
          type: 'string',
          enum: [
            'table',
            'board',
            'list',
            'calendar',
            'timeline',
            'gallery',
            'form',
            'chart',
            'map',
            'dashboard',
          ],
          description: 'The type of view to create.',
        },
        database_id: {
          description:
            'The database to add a view tab to. Accepts a Notion URL or a bare UUID. Mutually exclusive with `parent_page_id` and `dashboard_view_id`; exactly one must be provided.',
          type: 'string',
        },
        parent_page_id: {
          description:
            'A page to create an inline linked database view on, like the UI /linked command. Accepts a Notion URL or a bare UUID. The new linked view block is appended at the end of the page and references `data_source_id`. Mutually exclusive with `database_id` and `dashboard_view_id`; exactly one must be provided.',
          type: 'string',
        },
        dashboard_view_id: {
          description:
            "A dashboard view to add this view to as a widget, in a new row. Accepts a view:// URI, a Notion URL with ?v=, or a bare UUID. `type` can't be `dashboard`. Mutually exclusive with `database_id` and `parent_page_id`; exactly one must be provided.",
          type: 'string',
        },
        show_data_source_title: {
          description:
            'Whether the new linked view block shows its data source title above the view, like the Show data source title toggle in the Notion app. Defaults to true. Only valid with `parent_page_id`.',
          type: 'boolean',
        },
        configure: {
          description:
            'View configuration DSL directives and examples:\n- FILTER "Property" = "value" — filter rows. Relation values must be a page URL or UUID; person values must be a user URI (user://<user_id>), user UUID, or "me". Names are not supported for either.',
          type: 'string',
        },
      },
      ['data_source_id', 'name', 'type'],
    ),
  },
  {
    name: 'notion_update_view',
    upstreamName: 'notion-update-view',
    description: "Change a view's name, filters, sorts or layout.",
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        view_id: {
          type: 'string',
          description:
            'The view to update. Accepts a view:// URI, a Notion URL with ?v= parameter, or a bare UUID.',
        },
        name: {
          description: 'New name for the view.',
          type: 'string',
        },
        configure: {
          description:
            'View configuration DSL string. Supports FILTER, QUICK FILTER, SORT BY, GROUP BY, SUB GROUP BY, CARD LAYOUT, CARD SIZE, CALENDAR BY, TIMELINE BY, MAP BY, CHART, FORM, SHOW, HIDE, COVER, WRAP CELLS, WRAP PROPERTIES, FREEZE COLUMNS, ICON, WIDTH, SUBSET, and CLEAR directives. BY OPTION and BY GROUP apply only to status properties and rollups that return status values (Show original or Show unique).',
          type: 'string',
        },
      },
      ['view_id'],
    ),
  },
];

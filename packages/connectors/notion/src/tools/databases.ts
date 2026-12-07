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
    mutates: false,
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
            'Read-only SQLite query to execute against the data sources. Use a data source URL as the table name, e.g. SELECT * FROM "collection://..." WHERE .... Use only table and column names shown in the fetched `<sqlite-table>` definition; date properties use the expanded column names listed there, not the base name. Example: if the fetched schema has a date property `Due`, use `"date:Due:start"`, not `"Due"`. Properties of type `created_time` or `last_edited_time` keep their exact fetched base columns (e.g. `"Created"` only if listed). A formula or another property with a date-looking name or result does not automatically have `date:` columns or become queryable. Copy actual fetched columns, not property labels. Include every needed filter in WHERE (filters on views of the data source are not automatically applied). For time comparisons or ordering, normalize text timestamps with datetime(...) or date(...). SQL text values can omit rich-text mentions and formatting, and links can lose their destination. Use faithful rows mode or fetch the page before rewriting a rich-text property.',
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
    mutates: false,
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
          "SQL DDL CREATE TABLE statement defining the database schema. Cannot be combined with database_type. Column names must be double-quoted and type options use single quotes.\n\nProperty type syntax:\n- Simple: TITLE, RICH_TEXT, DATE, PEOPLE, CHECKBOX, URL, EMAIL, PHONE_NUMBER, FILES\n- SELECT('opt':color, ...) / MULTI_SELECT('opt':color, ...)\n- Option names can't contain commas: use '$1000+', not '$1,000+'. List separate options as 'A', 'B', not 'A, B'.\n- STATUS('Backlog':gray:to_do, 'Building':blue:in_progress, 'Shipped':green:complete); groups are to_do, in_progress, complete\n- NUMBER [FORMAT 'dollar'] / FORMULA('expression')\n- RELATION('ds') for a one-way relation\n- RELATION('ds', DUAL) for a two-way relation\n- RELATION('ds', DUAL 'Children') with a synced property name\n- RELATION('ds', DUAL 'Children' 'children') with a synced name and synced_id (for self-relations)\n- ROLLUP('rel_prop', 'target_prop', 'function')\n- UNIQUE_ID [PREFIX 'WEB-BUG'] / CREATED_TIME / LAST_EDITED_TIME\n- UNIQUE_ID PREFIX: 2-10 characters, a letter then letters, digits, or hyphens (e.g. 'TASK-ID', not 'TASK_ID' or 'T'). Each prefix can be used by only one data source per workspace, so prefer a specific prefix like 'WEB-BUG' over 'TASK'.\n- Any column: COMMENT 'description text' Colors: default, gray, brown, orange, yellow, green, blue, purple, pink, red.\n\n\nExamples:\n- Minimal: <example>CREATE TABLE (\"Name\" TITLE)</example>\n- With options: <example>CREATE TABLE (\"Name\" TITLE, \"Budget\" NUMBER FORMAT 'dollar', \"Tags\" MULTI_SELECT('eng':blue, 'design':pink), \"Task ID\" UNIQUE_ID PREFIX 'PRJ')</example>\n- Self-relations are a two-step flow: create the database, then use its data source ID with update_data_source to add paired properties such as RELATION('ds', DUAL 'Children' 'children').",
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
            "Semicolon-separated SQL DDL statements to update the schema. Supports ADD COLUMN, DROP COLUMN, RENAME COLUMN, and ALTER COLUMN SET.\n\nProperty type syntax:\n- Simple: TITLE, RICH_TEXT, DATE, PEOPLE, CHECKBOX, URL, EMAIL, PHONE_NUMBER, FILES\n- SELECT('opt':color, ...) / MULTI_SELECT('opt':color, ...)\n- Option names can't contain commas: use '$1000+', not '$1,000+'. List separate options as 'A', 'B', not 'A, B'.\n- STATUS('Backlog':gray:to_do, 'Building':blue:in_progress, 'Shipped':green:complete); groups are to_do, in_progress, complete\n- NUMBER [FORMAT 'dollar'] / FORMULA('expression')\n- RELATION('ds') for a one-way relation\n- RELATION('ds', DUAL) for a two-way relation\n- RELATION('ds', DUAL 'Children') with a synced property name\n- RELATION('ds', DUAL 'Children' 'children') with a synced name and synced_id (for self-relations)\n- ROLLUP('rel_prop', 'target_prop', 'function')\n- UNIQUE_ID [PREFIX 'WEB-BUG'] / CREATED_TIME / LAST_EDITED_TIME\n- UNIQUE_ID PREFIX: 2-10 characters, a letter then letters, digits, or hyphens (e.g. 'TASK-ID', not 'TASK_ID' or 'T'). Each prefix can be used by only one data source per workspace, so prefer a specific prefix like 'WEB-BUG' over 'TASK'.\n- Any column: COMMENT 'description text' Colors: default, gray, brown, orange, yellow, green, blue, purple, pink, red.\n\n\nExamples:\n- <example>ADD COLUMN \"Priority\" SELECT('High':red, 'Medium':yellow, 'Low':green); ADD COLUMN \"Due Date\" DATE</example>\n- <example>RENAME COLUMN \"Status\" TO \"Project Status\"</example>\n- <example>DROP COLUMN \"Old Property\"</example>\n- For a self-relation, add both relation properties in one call with matching DUAL names and IDs, such as <example>ADD COLUMN \"Parent\" RELATION('ds', DUAL 'Children' 'children')</example>.",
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
            'View configuration DSL directives and examples:\n- FILTER "Property" = "value" — filter rows. Relation values must be a page URL or UUID; person values must be a user URI (user://<user_id>), user UUID, or "me". Names are not supported for either.\n- QUICK FILTER "Property" — add a quick filter to the view\'s filter bar with no criteria; add a condition to preselect one (QUICK FILTER "Status" = "Done")\n- SORT BY "Property" ASC — sort rows\n- GROUP BY "Property" [BY OPTION | BY GROUP] [SHOW EMPTY | HIDE EMPTY] — group by property (required for board views)\n- SUB GROUP BY "Property" [BY OPTION | BY GROUP] [SHOW EMPTY | HIDE EMPTY] — add board sub-grouping BY OPTION and BY GROUP apply only to status properties and rollups that return status values (Show original or Show unique). For select and multi_select properties, omit both modifiers, even if the property is named "Status" (for example, GROUP BY "Status").\n- CARD LAYOUT default | compact — set board or gallery card layout\n- CARD SIZE small|medium|large — set gallery card size independently of its cover\n- CALENDAR BY "Property" — date property (required for calendar views)\n- TIMELINE BY "Start" TO "End" — date range (required for timeline views)\n- MAP BY "Property" — location property (required for map views)\n- CHART column|bar|line|donut|number — chart type with optional AGGREGATE, COLOR, HEIGHT, SORT, STACK BY, CAPTION\n- FORM CLOSE|OPEN — close/open form submissions\n- FORM ANONYMOUS true|false — toggle anonymous submissions\n- FORM PERMISSIONS none|reader|editor — set submission permissions\n- SHOW "Prop1", "Prop2" — set visible properties\n- WIDTH "Prop1" 320, "Prop2" 120 — set table column widths in pixels\n- COVER "Property" — cover image property\n- WRAP PROPERTIES true|false — wrap configured gallery property values\n- ICON "🚀" — view tab icon: an emoji, a Notion icon such as "icons/rocket_blue", or an image URL\n- SUBSET FILTER "Property" = "value"; SUBSET LIMIT 10000 — choose which XL database rows this view syncs (XL data sources only)\n\n\n<example>SHOW "Name", "Status", "Due Date"</example>\n<example>GROUP BY "Status" BY GROUP SHOW EMPTY; SUB GROUP BY "Priority"; CARD LAYOUT compact</example>\n<example>SHOW "Name", "Status"; CARD SIZE small; WRAP PROPERTIES true</example>\n<example>FILTER "Status" = "In Progress"; SORT BY "Due Date" ASC</example>\n<example>CALENDAR BY "Due Date"</example>\n<example>TIMELINE BY "Start" TO "End"</example>\n<example>FILTER "Company" = "Acme"</example>',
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
            'View configuration DSL string. Supports FILTER, QUICK FILTER, SORT BY, GROUP BY, SUB GROUP BY, CARD LAYOUT, CARD SIZE, CALENDAR BY, TIMELINE BY, MAP BY, CHART, FORM, SHOW, HIDE, COVER, WRAP CELLS, WRAP PROPERTIES, FREEZE COLUMNS, ICON, WIDTH, SUBSET, and CLEAR directives. BY OPTION and BY GROUP apply only to status properties and rollups that return status values (Show original or Show unique). For select and multi_select properties, omit both modifiers, even if the property is named "Status" (for example, GROUP BY "Status").',
          type: 'string',
        },
      },
      ['view_id'],
    ),
  },
];

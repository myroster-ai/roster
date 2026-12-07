/** ClickUp Docs and their pages. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';
import { closed, open, strings, workspaceId } from '../schema';

export const docsTools: ConnectorToolSpec[] = [
  {
    name: 'clickup_list_document_pages',
    description: 'List the pages of a ClickUp doc, without their content.',
    inputSchema: open(
      {
        document_id: { type: 'string', description: "Doc ID, e.g. 'ad-909705'." },
        workspace_id: workspaceId,
      },
      ['document_id'],
    ),
    mutates: false,
  },
  {
    name: 'clickup_get_document_pages',
    description: 'Read the content of pages in a ClickUp doc.',
    inputSchema: open(
      {
        document_id: { type: 'string', description: "Doc ID, e.g. 'ad-909705'." },
        page_ids: strings('Page IDs, from clickup_list_document_pages.'),
        content_format: { type: 'string', enum: ['text/md', 'text/plain'] },
        workspace_id: workspaceId,
      },
      ['document_id', 'page_ids'],
    ),
    mutates: false,
  },
  {
    name: 'clickup_create_document',
    description: 'Create a ClickUp doc in a space, folder or list.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        name: {
          type: 'string',
          description: 'Name and Title of the document',
        },
        parent: {
          type: 'object',
          properties: {
            id: {
              type: 'string',
              description: 'ID of the parent container (space, folder, or list)',
            },
            type: {
              type: 'string',
              enum: ['4', '5', '6', '7', '12'],
              description:
                "Type of the parent container ('4'=space, '5'=folder, '6'=list, '7'=everything, '12'=workspace)",
            },
          },
          required: ['id', 'type'],
          description: 'Parent container information',
        },
        visibility: {
          type: 'string',
          enum: ['PUBLIC', 'PRIVATE', 'PERSONAL', 'HIDDEN'],
          description: 'Document visibility setting',
        },
        create_page: {
          type: 'boolean',
          description: 'Whether to create an initial blank page',
        },
        workspace_id: workspaceId,
      },
      ['name', 'parent', 'visibility', 'create_page'],
    ),
  },
  {
    name: 'clickup_create_document_page',
    description: 'Add a page to a ClickUp doc.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        document_id: {
          type: 'string',
          description: 'ID of the document to create the page in (e.g.',
        },
        content: {
          type: 'string',
          description: 'Content of the page',
        },
        name: {
          type: 'string',
          description: 'Name and title of the page',
        },
        sub_title: {
          description: 'Subtitle of the page',
          type: 'string',
        },
        parent_page_id: {
          description: 'ID of the parent page (if this is a sub-page)',
          type: 'string',
        },
        content_format: {
          default: 'text/md',
          description: 'The format of the page content',
          type: 'string',
          enum: ['text/md', 'text/plain'],
        },
        workspace_id: workspaceId,
      },
      ['document_id', 'content', 'name'],
    ),
  },
  {
    name: 'clickup_update_document_page',
    description: 'Change a doc page: name, subtitle, or content (replace, append or prepend).',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        document_id: {
          type: 'string',
          description: 'ID of the document containing the page (e.g.',
        },
        page_id: {
          type: 'string',
          description: 'ID of the page to update (e.g.',
        },
        name: {
          description: 'New name for the page',
          type: 'string',
        },
        sub_title: {
          description: 'New subtitle for the page',
          type: 'string',
        },
        content: {
          description:
            'New content for the page (must be non-empty; clearing a page is not supported).',
          type: 'string',
          minLength: 1,
        },
        content_edit_mode: {
          default: 'replace',
          description:
            "How to apply `content`: 'append' adds it at the end of the existing page, 'prepend' inserts it before the existing content, 'replace' (default) OVERWRITES the entire…",
          type: 'string',
          enum: ['replace', 'append', 'prepend'],
        },
        content_format: {
          default: 'text/md',
          description: 'The format of the page content',
          type: 'string',
          enum: ['text/md', 'text/plain'],
        },
        workspace_id: workspaceId,
      },
      ['document_id', 'page_id'],
    ),
  },
  {
    name: 'clickup_list_document_page_attachments',
    description: 'List the files attached to a doc page.',
    inputSchema: open(
      {
        page_id: {
          type: 'string',
          description: 'ID of the doc page (e.g.',
        },
        cursor: {
          description: 'Cursor from a previous response to fetch the next page of results.',
          type: 'string',
        },
        limit: {
          description: 'Maximum number of attachments to return (1-100, default 50).',
          type: 'integer',
          minimum: 1,
          maximum: 100,
        },
        workspace_id: workspaceId,
      },
      ['page_id'],
    ),
    mutates: false,
  },
  {
    name: 'clickup_download_document_page_attachment',
    description: 'Get a short-lived download address for a doc page attachment.',
    inputSchema: open(
      {
        page_id: {
          type: 'string',
          description: 'ID of the doc page (e.g.',
        },
        attachment_id: {
          type: 'string',
          description:
            'Attachment ID — the `id` field returned by clickup_list_document_page_attachments for the page.',
        },
        workspace_id: workspaceId,
      },
      ['page_id', 'attachment_id'],
    ),
    mutates: false,
  },
];

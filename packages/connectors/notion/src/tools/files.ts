/** Files and attachments. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';
import { closed, open } from '../schema';

export const filesTools: ConnectorToolSpec[] = [
  {
    name: 'notion_get_file_download_urls',
    upstreamName: 'notion-get-file-download-urls',
    description: 'Get download addresses for the files a fetched page cites.',
    inputSchema: open(
      {
        references: {
          description:
            'Stable notion-file-block:// file references, copied exactly from the Markdown returned by fetch. Up to 25 per call.',
          minItems: 1,
          maxItems: 25,
          type: 'array',
          items: {
            type: 'string',
          },
        },
      },
      ['references'],
    ),
    mutates: false,
  },
  {
    name: 'notion_download_attachment',
    upstreamName: 'notion-download-attachment',
    description: 'Read a small text attachment made with notion_create_attachment.',
    inputSchema: open(
      {
        file_upload_id: {
          type: 'string',
          description: 'The FileUpload ID returned by the create-attachment tool.',
        },
      },
      ['file_upload_id'],
    ),
    mutates: false,
  },
  {
    name: 'notion_create_attachment',
    upstreamName: 'notion-create-attachment',
    description: 'Upload an attachment to Notion: small text, or a file from a public URL.',
    mutates: true,
    destructive: false,
    inputSchema: closed({
      filename: {
        description:
          'The filename to create in Notion, including a supported extension such as .html, .md, .pdf, or .png. Required with content and source_url. Omit it with source_file_id; the stored upload already carries a filename.',
        type: 'string',
        minLength: 1,
      },
      content_type: {
        description:
          'Optional MIME type, such as text/html or application/pdf. It must match the filename extension; omit it to infer the type from the filename. Omit it with source_file_id; the stored upload already carries a content type.',
        type: 'string',
        minLength: 1,
        maxLength: 255,
      },
      content: {
        description:
          'The complete UTF-8 text content of the file. Maximum 200 KiB after UTF-8 encoding. Requires filename. Examples: <example><!doctype html><html><body><h1>Report</h1></body></html></example> or <example># Notes',
        type: 'string',
        maxLength: 204800,
      },
      source_url: {
        description:
          'A direct, publicly reachable HTTPS URL from which Notion can download the file within one minute. Notion makes a metadata-only HEAD request when supported, then a GET. Redirects, private network addresses, custom request headers, and cookies are not supported. Downloads are limited to 5 MiB for free workspaces and 50 MiB for paid workspaces. Requires filename.',
        type: 'string',
        minLength: 1,
        maxLength: 8192,
      },
      source_file_id: {
        description:
          "The ID of a file upload this exact integration already created. Use create_file_upload when available; otherwise run `ntn files create` or use the Notion File Upload API with this integration's token. Its status must be uploaded. An upload created with a different token is not visible. Example: <example>1e2f3a4b-5c6d-7e8f-9a0b-1c2d3e4f5a6b</example>.",
        type: 'string',
        minLength: 1,
        maxLength: 36,
      },
    }),
  },
  {
    name: 'notion_create_file_upload',
    upstreamName: 'notion-create-file-upload',
    description: 'Get a short-lived address to upload one local file to Notion.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        filename: {
          type: 'string',
          minLength: 1,
          description:
            'The filename to create in Notion, including a supported extension such as .pdf, .png, or .zip.',
        },
        content_type: {
          description:
            'Optional MIME type, such as application/pdf or image/png. Prefer omitting it so the type is inferred from the filename: a type that disagrees with the extension is stored as given, and the file then renders as the wrong kind.',
          type: 'string',
          minLength: 1,
          maxLength: 255,
        },
      },
      ['filename'],
    ),
  },
];

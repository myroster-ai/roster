/** Comments, discussions and suggested edits. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';
import { closed, open, pageId } from '../schema';

export const commentsTools: ConnectorToolSpec[] = [
  {
    name: 'notion_get_comments',
    upstreamName: 'notion-get-comments',
    description: 'Read the comments and discussions on a page.',
    inputSchema: open(
      {
        page_id: pageId,
        include_resolved: { type: 'boolean', description: 'Include resolved discussions.' },
      },
      ['page_id'],
    ),
    mutates: false,
  },
  {
    name: 'notion_create_comment',
    upstreamName: 'notion-create-comment',
    description:
      'Comment on a page, on a piece of its text (selection_with_ellipsis), or reply in a ' +
      'discussion (discussion_id).',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        page_id: pageId,
        markdown: { type: 'string', description: 'The comment.' },
        selection_with_ellipsis: {
          type: 'string',
          description: '~10 characters from each end of the text to comment on, joined by "...".',
        },
        discussion_id: { type: 'string', description: 'Discussion to reply in.' },
        reply_to_comment_id: { type: 'string', description: 'Comment to reply to.' },
      },
      ['page_id', 'markdown'],
    ),
  },
  {
    name: 'notion_update_comment',
    upstreamName: 'notion-update-comment',
    description: 'Rewrite a comment this person wrote.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        comment_id: {
          type: 'string',
          description:
            'The comment ID, with or without dashes. Use the id of a <comment> from get_comments, or the id returned by create_comment.',
        },
        markdown: {
          type: 'string',
          description:
            'The full replacement text for the comment, as inline Markdown. It replaces the whole comment, so include any text you want to keep. Use the same inline syntax as create_comment. Lists, headings, and other block-level Markdown are not supported in comments.',
        },
      },
      ['comment_id', 'markdown'],
    ),
  },
  {
    name: 'notion_delete_comment',
    upstreamName: 'notion-delete-comment',
    description: 'Delete a comment this person wrote.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        comment_id: {
          type: 'string',
          description:
            'The comment ID, with or without dashes. Use the id of a <comment> from get_comments, or the id returned by create_comment.',
        },
      },
      ['comment_id'],
    ),
  },
  {
    name: 'notion_set_discussion_resolved',
    upstreamName: 'notion-set-discussion-resolved',
    description: 'Resolve or reopen a discussion.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        discussion_id: {
          type: 'string',
          description:
            'The discussion ID or URL, such as the id of a <discussion> from get_comments (discussion://pageId/blockId/discussionId) or the discussion_id returned by create_comment.',
        },
        resolved: {
          type: 'boolean',
          description: 'True to resolve the discussion, false to reopen it.',
        },
      },
      ['discussion_id', 'resolved'],
    ),
  },
  {
    name: 'notion_set_comment_reaction',
    upstreamName: 'notion-set-comment-reaction',
    description: 'Add or remove an emoji reaction on a comment.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        comment_id: {
          type: 'string',
          description:
            'The comment ID, with or without dashes. Use the id of a <comment> from get_comments, or the id returned by create_comment.',
        },
        emoji: {
          type: 'string',
          description: 'One standard Unicode emoji.',
        },
        reacted: {
          type: 'boolean',
          description: 'True to add the reaction, false to remove it.',
        },
      },
      ['comment_id', 'emoji', 'reacted'],
    ),
  },
  {
    name: 'notion_create_suggested_edit',
    upstreamName: 'notion-create-suggested-edit',
    description:
      "Suggest a change to a page's text, for someone to accept or reject, without changing the page.",
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        page_id: {
          type: 'string',
          description: 'Page UUID or URL containing the target text.',
        },
        old_text: {
          type: 'string',
          description:
            'Unique, non-empty exact text copied from the accepted Notion Markdown returned by fetch.',
        },
        new_text: {
          type: 'string',
          description:
            'Proposed Notion Markdown. With replace, it replaces old_text; use an empty string to suggest deletion. With insert_before or insert_after, it is only the text to insert and old_text remains unchanged.',
        },
        mode: {
          description: 'How to apply new_text relative to old_text. Defaults to replace.',
          type: 'string',
          enum: ['replace', 'insert_before', 'insert_after'],
        },
        property_name: {
          description:
            'Exact page title or database title/text property name. Omit for page body text.',
          type: 'string',
        },
        comment: {
          description: 'Optional inline Markdown comment that starts the suggestion thread.',
          type: 'string',
        },
      },
      ['page_id', 'old_text', 'new_text'],
    ),
  },
  {
    name: 'notion_get_suggested_edit',
    upstreamName: 'notion-get-suggested-edit',
    description: 'Read a pending suggested edit: the before and after.',
    inputSchema: open(
      {
        suggested_edit_url: {
          type: 'string',
          description:
            'Pending suggested-edit discussion URL returned by get_comments or create_suggested_edit.',
        },
      },
      ['suggested_edit_url'],
    ),
    mutates: false,
  },
  {
    name: 'notion_resolve_suggested_edit',
    upstreamName: 'notion-resolve-suggested-edit',
    description: 'Accept or reject a suggested edit.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        suggested_edit_url: {
          type: 'string',
          description:
            'Pending suggested-edit discussion URL returned by get_comments or create_suggested_edit.',
        },
        action: {
          type: 'string',
          enum: ['accept', 'reject'],
          description: 'Whether to apply or discard the suggestion.',
        },
      },
      ['suggested_edit_url', 'action'],
    ),
  },
];

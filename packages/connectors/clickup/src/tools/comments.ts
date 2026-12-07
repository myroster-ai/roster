/** Comments on tasks, lists and views, and their threads. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';
import { closed, open, taskId, workspaceId } from '../schema';

export const commentsTools: ConnectorToolSpec[] = [
  {
    name: 'clickup_get_task_comments',
    description: 'Read the comments on a task.',
    inputSchema: open({ task_id: taskId, workspace_id: workspaceId }, ['task_id']),
    mutates: false,
  },
  {
    name: 'clickup_create_comment',
    description:
      'Comment on a task, list or view, or reply to a comment (reply_to_id). Markdown. To ' +
      'mention someone, write [@Name](#user_mention#<user id>).',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        comment_text: { type: 'string', description: 'The comment, in Markdown.' },
        entity_type: { type: 'string', enum: ['task', 'list', 'view'] },
        entity_id: { type: 'string', description: 'ID of the task, list or view.' },
        reply_to_id: { type: 'string', description: 'Comment to reply to.' },
        notify_all: { type: 'boolean', description: 'Notify all assignees.' },
        workspace_id: workspaceId,
      },
      ['comment_text'],
    ),
  },
  {
    name: 'clickup_update_comment',
    description: 'Rewrite a comment, resolve it, or reassign it.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        comment_id: {
          type: 'string',
          minLength: 1,
          description: 'ID of the comment to update.',
        },
        comment_text: {
          type: 'string',
          maxLength: 40000,
          description:
            'New comment content that replaces the existing text. Cannot be empty or whitespace-only. Supports Markdown formatting. To @mention a user, write [@Name](#user_mention#user_id) inline — user_id MUST be a numeric ClickUp user id from clickup_resolve_assignees. A GitHub pull request URL written bare or as [url](url) shows as a live pull request chip; [title](url) stays a titled link. External image URLs are not shown as images; send the URL as a plain link.',
        },
        resolved: {
          type: 'boolean',
          description: 'Mark the comment as resolved (true) or unresolved (false).',
        },
        assignee: {
          description:
            'User to assign the comment to: user ID, email, username, or "me" (resolved automatically).',
          type: ['number', 'string'],
        },
        workspace_id: workspaceId,
      },
      ['comment_id'],
    ),
  },
  {
    name: 'clickup_delete_comment',
    description: 'Delete a comment.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        comment_id: {
          type: 'string',
          minLength: 1,
          description: 'ID of the comment to delete.',
        },
        workspace_id: workspaceId,
      },
      ['comment_id'],
    ),
  },
  {
    name: 'clickup_get_threaded_comments',
    description: 'Read the replies to a comment, 25 at a time.',
    inputSchema: open(
      {
        comment_id: {
          type: 'string',
          description: 'ID of the parent comment to get threaded replies for.',
        },
        start: {
          description:
            'Timestamp (in milliseconds) to start retrieving replies from, as a number or as the date text returned on a comment.',
          type: ['number', 'string'],
        },
        start_id: {
          type: 'string',
          description: 'Reply ID to start from.',
        },
        workspace_id: workspaceId,
      },
      ['comment_id'],
    ),
    mutates: false,
  },
];

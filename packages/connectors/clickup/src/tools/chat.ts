/** ClickUp Chat: channels, messages, threads, direct messages and reactions. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';
import { closed, open, workspaceId } from '../schema';

export const chatTools: ConnectorToolSpec[] = [
  {
    name: 'clickup_get_chat_channels',
    description: 'List chat channels.',
    inputSchema: open({
      cursor: {
        description: 'Cursor for pagination.',
        type: 'string',
      },
      limit: {
        default: 100,
        description: 'Maximum number of channels to return (1-100).',
        type: 'integer',
        minimum: 1,
        maximum: 100,
      },
      workspace_id: workspaceId,
    }),
  },
  {
    name: 'clickup_get_chat_channel_messages',
    description:
      "Read a chat channel's messages. Threads come from clickup_get_chat_message_replies.",
    inputSchema: open(
      {
        channel_id: {
          type: 'string',
          description: 'ID of the chat channel to get messages from.',
        },
        cursor: {
          description: 'Cursor for pagination.',
          type: 'string',
        },
        limit: {
          description: 'Maximum number of messages to return (1-100).',
          type: 'integer',
          minimum: 1,
          maximum: 100,
        },
        include_reactions: {
          description:
            'When true, attach reactions (count, user IDs, and reacted_by_me per emoji shortcode) to each returned item.',
          type: 'boolean',
        },
        workspace_id: workspaceId,
      },
      ['channel_id'],
    ),
  },
  {
    name: 'clickup_get_chat_message',
    description: 'Read one chat message or reply.',
    inputSchema: open(
      {
        message_id: {
          type: 'string',
          description: 'ID of the chat message or reply to read.',
        },
        include_reactions: {
          description:
            'When true, include reactions (count, user IDs, and reacted_by_me per emoji shortcode) for this message.',
          type: 'boolean',
        },
        workspace_id: workspaceId,
      },
      ['message_id'],
    ),
  },
  {
    name: 'clickup_get_chat_message_replies',
    description: 'Read the replies in a chat thread.',
    inputSchema: open(
      {
        message_id: {
          type: 'string',
          description: 'ID of the chat message to get replies from.',
        },
        cursor: {
          description: 'Cursor for pagination.',
          type: 'string',
        },
        limit: {
          description: 'Maximum number of replies to return (1-100).',
          type: 'integer',
          minimum: 1,
          maximum: 100,
        },
        include_reactions: {
          description:
            'When true, attach reactions (count, user IDs, and reacted_by_me per emoji shortcode) to each returned item.',
          type: 'boolean',
        },
        workspace_id: workspaceId,
      },
      ['message_id'],
    ),
  },
  {
    name: 'clickup_send_chat_message',
    description:
      'Send a chat message, a threaded reply (parent_message_id) or a direct message (user_ids). Markdown; mention with [@Name](#user_mention#<user id>).',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        channel_id: {
          description: 'ID of the chat channel to send the message to.',
          type: 'string',
        },
        user_ids: {
          description:
            'Numeric user IDs (1-15) of the people to message directly, instead of channel_id.',
          minItems: 1,
          maxItems: 15,
          type: 'array',
          items: {
            type: 'string',
            pattern: '^\\d+$',
          },
        },
        content: {
          type: 'string',
          description: 'Message content to send (supports markdown).',
        },
        parent_message_id: {
          description: 'ID of the parent message to reply to.',
          type: 'string',
        },
        send_reply_to_channel: {
          description:
            'Only with parent_message_id: also show the reply in the channel, like the app\'s "Send reply outside thread".',
          type: 'boolean',
        },
        type: {
          default: 'message',
          description: 'Type of message to send.',
          type: 'string',
          enum: ['message', 'post'],
        },
        content_format: {
          default: 'text/md',
          description: 'Format of the message content.',
          type: 'string',
          enum: ['text/md', 'text/plain'],
        },
        assignee: {
          description:
            'User to assign the message to: user ID, email, username, or "me" (resolved automatically).',
          type: 'string',
        },
        group_assignee: {
          description: 'Group ID to assign the message to.',
          type: 'string',
        },
        followers: {
          description:
            'Users to add as followers of the message: user IDs, emails, usernames, or "me" (resolved automatically).',
          type: 'array',
          items: {
            type: 'string',
          },
        },
        post_title: {
          description: "Title for the post (required if type is 'post').",
          type: 'string',
        },
        post_type: {
          description: "Kind of post (required if type is 'post').",
          type: 'string',
          enum: ['Update', 'Announcement', 'Idea', 'Discussion'],
        },
        workspace_id: workspaceId,
      },
      ['content'],
    ),
  },
  {
    name: 'clickup_update_chat_message',
    description: 'Edit a chat message or post you sent, resolve it, or change its assignee.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        message_id: {
          type: 'string',
          description: 'ID of the message or reply to edit.',
        },
        content: {
          description: 'The full new message in Markdown.',
          type: 'string',
          minLength: 1,
        },
        post_title: {
          description: 'New title.',
          type: 'string',
          maxLength: 255,
        },
        post_type: {
          description: 'New kind of post.',
          type: 'string',
          enum: ['Update', 'Announcement', 'Idea', 'Discussion'],
        },
        resolved: {
          description: 'Mark the message resolved (true) or unresolved (false).',
          type: 'boolean',
        },
        assignee: {
          description:
            'User to assign: user ID, email, username, or "me" (resolved automatically), or "unassigned" to clear.',
          type: 'string',
        },
        group_assignee: {
          description: 'Group ID to assign the message to.',
          type: 'string',
        },
        workspace_id: workspaceId,
      },
      ['message_id'],
    ),
  },
  {
    name: 'clickup_delete_chat_message',
    description:
      "Delete a chat message. Deleting a thread's first message deletes its replies too.",
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        message_id: {
          type: 'string',
          description: 'ID of the chat message, reply or post to delete.',
        },
        workspace_id: workspaceId,
      },
      ['message_id'],
    ),
  },
  {
    name: 'clickup_react_to_chat_message',
    description: 'Add or remove your emoji reaction on a chat message, e.g. "+1" or "eyes".',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        message_id: {
          type: 'string',
          description: 'ID of the chat message or reply to react to.',
        },
        action: {
          type: 'string',
          enum: ['add', 'remove'],
          description:
            "'add' puts the authenticated user's reaction on the message; 'remove' takes it off.",
        },
        reaction: {
          type: 'string',
          description: 'Primary emoji shortcode, lowercase, e.g.',
        },
        workspace_id: workspaceId,
      },
      ['message_id', 'action', 'reaction'],
    ),
  },
];

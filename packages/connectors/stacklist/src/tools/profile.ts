/** Your profile, or a workspace profile you administer. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';

export const profileTools: ConnectorToolSpec[] = [
  {
    name: 'stacklist_get_profile',
    upstreamName: 'get_profile',
    description:
      "Get a profile: name, bio, social links, CTAs, featured stacks and settings; yours by default, a workspace's with workspaceId. featuredStacks is the public view and leaves out private stacks; get_workspace_contents (show_on_workspace_profile) has the raw flag.",
    inputSchema: {
      type: 'object',
      properties: { workspaceId: { type: 'string', format: 'uuid' } },
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_update_profile',
    upstreamName: 'update_profile',
    description:
      'Update your profile, or a workspace profile with workspaceId (workspace admin). READ-BEFORE-WRITE: if the profile already has a different non-empty introduction (notes/bio), nothing is written and ALREADY_EXISTS returns it. Retry with replaceExisting: true only if the user explicitly asked to replace it; otherwise show it and confirm first. Appearance and visibility fields always apply. Fields by mode: get_help topic "profile".',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', format: 'uuid' },
        displayName: { type: 'string', maxLength: 100 },
        bio: {
          type: 'string',
          maxLength: 2000,
          description: 'Workspace mode only; users use notes.',
        },
        notes: {
          type: 'string',
          maxLength: 2000,
          description: 'Profile introduction: max 500 chars (user), 500 (workspace).',
        },
        fullName: { type: 'string', maxLength: 200, description: 'User mode only' },
        username: {
          type: 'string',
          minLength: 1,
          maxLength: 100,
          description: 'User mode only - must be unique',
        },
        slug: {
          type: 'string',
          minLength: 1,
          maxLength: 50,
          pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$',
          description: 'Workspace mode only: the hub URL handle; unique.',
        },
        photoUrl: {
          anyOf: [
            { type: 'string', const: '' },
            { type: 'string', format: 'uri' },
          ],
          description: 'Photo, or workspace logo; "" clears',
        },
        coverUrl: {
          anyOf: [
            { type: 'string', const: '' },
            { type: 'string', format: 'uri' },
          ],
          description: '"" clears',
        },
        mainColor: {
          anyOf: [
            { type: 'string', const: '' },
            { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$' },
          ],
          description: '"" clears',
        },
        profileTemplate: { type: 'string', enum: ['full-width', 'boxed'] },
        privateProfile: {
          type: 'boolean',
          description:
            'User mode only: hides your profile page, not your stacks: a public stack\'s link still opens, nor your personal workspace (get_help topic "profile").',
        },
        isPublic: {
          type: 'boolean',
          description:
            'Workspace mode only: whether the hub page is public, not its stacks (get_help topic "profile").',
        },
        replaceExisting: {
          type: 'boolean',
          description: 'Overwrite an existing introduction; only when the user asked to.',
        },
      },
      additionalProperties: false,
    },
    mutates: true,
    destructive: true,
  },
  {
    name: 'stacklist_manage_profile_element',
    upstreamName: 'manage_profile_element',
    description:
      'Manage a profile\'s social links, action chips (up to 6 pill buttons) and its single primary CTA. To feature stacks, use manage_featured_stacks. READ-BEFORE-WRITE: a write that would overwrite content returns ALREADY_EXISTS with it. Retry with replaceExisting: true only if the user explicitly asked to replace; otherwise show it and confirm first. Actions: get_help topic "profile".',
    inputSchema: {
      type: 'object',
      properties: {
        element: { type: 'string', enum: ['social_links', 'cta', 'action_chips'] },
        action: {
          type: 'string',
          enum: ['add', 'remove', 'set', 'reorder'],
          description:
            'social_links/action_chips: add | remove | set | reorder. cta: set | remove.',
        },
        workspaceId: {
          type: 'string',
          format: 'uuid',
          description: 'Manage a workspace profile (workspace admin).',
        },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              url: { type: 'string' },
              title: { type: 'string' },
              iconId: { type: 'string' },
            },
            required: ['url'],
            additionalProperties: false,
          },
          description: 'Links or chips for add/set (chips max 6); [] with "set" removes all.',
        },
        itemId: { type: 'string', description: 'Link or chip to remove.' },
        order: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'reorder: item ids in order',
        },
        replaceExisting: {
          type: 'boolean',
          description: 'Overwrite existing content; only when the user asked to.',
        },
        title: { type: 'string', maxLength: 200, description: 'CTA button text (cta set)' },
        url: {
          type: 'string',
          description: 'CTA URL: http(s), mailto: (type "email") or tel: (type "tel").',
        },
        type: {
          type: 'string',
          enum: ['web', 'email', 'tel'],
          description: 'CTA type (cta set, default "web")',
        },
      },
      required: ['element', 'action'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: true,
  },
  {
    name: 'stacklist_manage_featured_stacks',
    upstreamName: 'manage_featured_stacks',
    description:
      'Feature, unfeature or reorder stacks on a profile. Featuring a PRIVATE stack you own makes it PUBLIC, so it needs confirmed: true, given only after the user agrees. Without workspaceId, a public stack you collaborate on as an editor can go on your profile too. With workspaceId the stack must be in that workspace and public. Rules: get_help topic "profile".',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['feature', 'unfeature', 'reorder'] },
        stackId: { type: 'string', format: 'uuid' },
        stackName: { type: 'string', minLength: 1 },
        stackOrder: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          minItems: 1,
          description: 'reorder: featured stacks top to bottom, as ids or names.',
        },
        workspaceId: { type: 'string', format: 'uuid' },
        displayVariant: {
          type: 'string',
          enum: ['compact', 'expanded'],
          description: 'On a featured stack, changes it in place.',
        },
        confirmed: { type: 'boolean', description: 'Required to feature a PRIVATE stack.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: true,
  },
];

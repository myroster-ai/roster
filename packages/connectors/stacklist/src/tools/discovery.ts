/** How findable a stack or profile is, and the AI help to improve it. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';

export const discoveryTools: ConnectorToolSpec[] = [
  {
    name: 'stacklist_analyze_content',
    upstreamName: 'analyze_content',
    description:
      "Compute a stack's content quality: quality score, card count, notes coverage % and tag coverage %. Uses no AI credits. Pass stackId or stackName.",
    inputSchema: {
      type: 'object',
      properties: {
        stackId: { type: 'string', format: 'uuid' },
        stackName: { type: 'string', minLength: 1 },
      },
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_check_ai_discoverability',
    upstreamName: 'check_ai_discoverability',
    description:
      'Score how well AI systems can discover a stack, or, without a stack, your profile (GEO, AI discoverability and SEO scores; workspaceId for a workspace profile).',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', format: 'uuid' },
        stackId: { type: 'string', format: 'uuid' },
        stackName: { type: 'string', minLength: 1 },
        target: { type: 'string', enum: ['stack', 'profile'] },
      },
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_suggest_improvements',
    upstreamName: 'suggest_improvements',
    description:
      "AI improvement suggestions. For a stack: cards to add, organization tips and cross-stack links. Without a stack: your profile's completeness, featuring and GEO tips (workspaceId for a workspace profile).",
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', format: 'uuid' },
        stackId: { type: 'string', format: 'uuid' },
        stackName: { type: 'string', minLength: 1 },
        target: { type: 'string', enum: ['stack', 'profile'] },
      },
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_suggest_card_note',
    upstreamName: 'suggest_card_note',
    description:
      'Draft one note for a card from the page text Stacklist stored for it, and nothing else: one or two sentences with a fact from that page (a name, number or date), readable on its own, with no dash and no opener like "This page" or "It". Writes nothing. Show the user suggestion.notes; save it only if they agree, with update_card notes. Needs write access to the card. suggestion is null when the card has no stored page text (code NO_STORED_CONTENT) or the draft broke a rule (SUGGESTION_REJECTED, reason says which; you may call again). One card per call.',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: {
          type: 'string',
          format: 'uuid',
          description: "The card's `id`, not its `card_id`",
        },
      },
      required: ['cardId'],
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_suggest_hub_bio',
    upstreamName: 'suggest_hub_bio',
    description:
      'Draft one introduction for a hub (workspaceId: its bio; owner or admin) or, without workspaceId, your own profile (notes). Built only from the persona\'s stated facts, the public stacks shown on the page and the current text; never from a guessed persona field (personaStatus "unconfirmed": the brand\'s identity is not confirmed, so its persona was not used). 120 to 240 characters, first person, niche first. Writes nothing. Show the user suggestion.text; save it only if they agree, with update_profile (bio for a hub, notes for a profile; replacing existing text needs replaceExisting: true and their yes). suggestion is null when there is nothing to build from (NO_SOURCE_MATERIAL) or the draft broke a rule (SUGGESTION_REJECTED, reason says which; you may call again).',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: {
          type: 'string',
          format: 'uuid',
          description: 'The hub (workspace). Leave out for your own profile.',
        },
      },
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_get_stack_analytics',
    upstreamName: 'get_stack_analytics',
    description:
      'Traffic for a stack over 7, 30 or 90 days (views, crawler and AI hits, card opens, likes, shares, duplicates) with deltas and signals explaining it. Use it BEFORE check_ai_discoverability to see the symptom. ANALYTICS_CACHE_COLD: ask the user to open the Analytics tab first.',
    inputSchema: {
      type: 'object',
      properties: {
        stackId: { type: 'string', format: 'uuid' },
        stackName: { type: 'string', minLength: 1 },
        windowDays: { type: 'number', enum: [7, 30, 90], default: 30 },
      },
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_auto_tag_cards',
    upstreamName: 'auto_tag_cards',
    description:
      'Generate tags with AI for every card in a stack, from card titles, notes and URLs. Pass stackId or stackName.',
    inputSchema: {
      type: 'object',
      properties: {
        stackId: { type: 'string', format: 'uuid' },
        stackName: { type: 'string', minLength: 1 },
      },
      additionalProperties: false,
    },
    mutates: true,
    destructive: false,
  },
  {
    name: 'stacklist_generate_summary',
    upstreamName: 'generate_summary',
    description:
      "Stacklist's generator writes a stack's or collection's summary and FAQ in one run and can refuse (reason relayed). Shown in Stack Details (stacks only). forceRegenerate and maxLength are ignored.",
    inputSchema: {
      type: 'object',
      properties: {
        stackId: { type: 'string', format: 'uuid' },
        stackName: { type: 'string', minLength: 1 },
        collectionId: { type: 'string', minLength: 1, maxLength: 128 },
        workspaceId: { type: 'string', format: 'uuid' },
        forceRegenerate: { type: 'boolean' },
        maxLength: { type: 'number' },
      },
      additionalProperties: false,
    },
    mutates: true,
    destructive: false,
  },
  {
    name: 'stacklist_generate_faq',
    upstreamName: 'generate_faq',
    description:
      "Stacklist's generator writes the FAQ (stack or collection) in generate_summary's run and can refuse (reason relayed). Shown in Stack Details (stacks only). itemCount and forceRegenerate are ignored. Surfaces: a `faq` block via update_surface_blocks.",
    inputSchema: {
      type: 'object',
      properties: {
        stackId: { type: 'string', format: 'uuid' },
        stackName: { type: 'string', minLength: 1 },
        collectionId: { type: 'string', minLength: 1, maxLength: 128 },
        workspaceId: { type: 'string', format: 'uuid' },
        forceRegenerate: { type: 'boolean' },
        itemCount: { type: 'number' },
      },
      additionalProperties: false,
    },
    mutates: true,
    destructive: false,
  },
];

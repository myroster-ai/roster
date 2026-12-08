/** Stacks and cards: browse, search, save, change and delete. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';

export const stacksTools: ConnectorToolSpec[] = [
  {
    name: 'stacklist_list_stacks',
    upstreamName: 'list_stacks',
    description:
      'List your stacks without their cards (get_stack_contents has those), 20 per call by default, max 50. scope "all" adds shared and workspace stacks. If pagination.hasMore, call again with offset + limit. fields "all" returns every stored field.',
    inputSchema: {
      type: 'object',
      properties: {
        sortBy: {
          type: 'string',
          enum: ['updated_at', 'created_at', 'name'],
          default: 'updated_at',
        },
        order: { type: 'string', enum: ['asc', 'desc'], default: 'desc' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        offset: { type: 'integer', minimum: 0, default: 0 },
        cursor: { type: 'string' },
        scope: { type: 'string', enum: ['owned', 'all', 'shared'], default: 'owned' },
        fields: { type: 'string', enum: ['trimmed', 'all'], default: 'trimmed' },
      },
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_get_stack_contents',
    upstreamName: 'get_stack_contents',
    description:
      'Get a stack and its cards by stackId or stackName (case-insensitive), 25 cards per call by default, max 100. Each card\'s `id` is the id card tools take; `website` is the saved link. Card `visibility` is what the public sees; `privacy` is its own setting. If pagination.hasMore, call again with offset + limit. fields "all" returns every stored field. rawText true returns text exactly as stored (dashes kept). Fields: get_help topic "stacks".',
    inputSchema: {
      type: 'object',
      properties: {
        stackId: { type: 'string', format: 'uuid' },
        stackName: { type: 'string', minLength: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
        offset: { type: 'integer', minimum: 0, default: 0 },
        fields: { type: 'string', enum: ['trimmed', 'all'], default: 'trimmed' },
        rawText: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_search_stacks',
    upstreamName: 'search_stacks',
    description:
      'Keyword search over your stacks\' names and notes. Card content: search_cards. By meaning: search_semantic_similar. `category` is an exact, case-sensitive match (e.g. "podcast"), not a keyword; most stacks have none, so it can legitimately return nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 500 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        offset: { type: 'integer', minimum: 0, default: 0 },
        category: { type: 'string' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_search_cards',
    upstreamName: 'search_cards',
    description:
      "Keyword search over your cards' titles, notes and URLs. Results carry a short envelope (summary, tags, key entities), not the body; get_card_content reads more. Mention token_economy only if the user asks about tokens or cost. By meaning: search_semantic_similar. Stacks: search_stacks.",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 500 },
        stackId: { type: 'string', format: 'uuid' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 20 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_search_semantic_similar',
    upstreamName: 'search_semantic_similar',
    description:
      'Find stacks or cards similar in meaning to a given one. Costs 2 search credits; keyword search (search_stacks, search_cards) is cheaper. Mention token_economy only if the user asks about tokens or cost. SEED_NOT_EMBEDDED: too new to compare, nothing ran; never report it as "nothing similar", use keyword search and retry later. An empty result is real.',
    inputSchema: {
      type: 'object',
      properties: {
        resourceType: { type: 'string', enum: ['stack', 'card'] },
        resourceId: { type: 'string', format: 'uuid' },
        resourceName: { type: 'string', minLength: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
        similarityThreshold: { type: 'number', minimum: 0, maximum: 1, default: 0.7 },
      },
      required: ['resourceType'],
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_get_trending_stacks',
    upstreamName: 'get_trending_stacks',
    description:
      'Trending public stacks across the Stacklist community, by timeframe (default "week"). Does not require authentication.',
    inputSchema: {
      type: 'object',
      properties: {
        timeframe: { type: 'string', enum: ['day', 'week', 'month', 'all'], default: 'week' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_get_recent_activity',
    upstreamName: 'get_recent_activity',
    description:
      'Your most recently saved or updated stacks and cards, newest first. Use it for "what did I save recently?" or "show my latest activity".',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
        offset: { type: 'integer', minimum: 0, default: 0 },
        type: { type: 'string', enum: ['all', 'stacks', 'cards'], default: 'all' },
      },
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_get_card_content',
    upstreamName: 'get_card_content',
    description:
      'Read one saved card. mode "aco" (default): its envelope (summary, tags, key entities), ~200 tokens; body_available and body_tokens say if a full read is worth it. Use "full" or "both" only for facts the summary lacks or when the user asks for the full text. "outline": headings and body version; read it before editing an article. Mention token_economy only if the user asks about tokens or cost. cardId is the card\'s `id`, not `card_id`; WRONG_ID_FIELD carries metadata.correctId to retry with. Ids: get_help topic "cards"; article fields: "articles".',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', format: 'uuid' },
        mode: { type: 'string', enum: ['aco', 'full', 'both', 'outline'], default: 'aco' },
      },
      required: ['cardId'],
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_validate_urls',
    upstreamName: 'validate_urls',
    description:
      'Check that URLs are reachable before citing or saving them (max 20): "reachable", "unreachable" (confirmed dead) or "unknown" (treat as valid). Use it for URLs you have not seen in search or tool results.',
    inputSchema: {
      type: 'object',
      properties: {
        urls: {
          type: 'array',
          items: { type: 'string', format: 'uri' },
          minItems: 1,
          maxItems: 20,
        },
      },
      required: ['urls'],
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_enrich',
    upstreamName: 'enrich',
    description:
      'Turn a URL or text into an Atomic Content Object (tags, summary, classification, key entities) without saving anything; save_to_stacklist keeps it. Exactly one of url or content, or mode "batch" with up to 25 items, each with one; a failed item does not fail the batch, so retry only the failed indices.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['single', 'batch'], default: 'single' },
        url: { type: 'string', format: 'uri' },
        content: { type: 'string', minLength: 1, maxLength: 500000 },
        title: { type: 'string', maxLength: 500 },
        depth: { type: 'string', enum: ['basic', 'standard', 'deep'], default: 'standard' },
        source_type: {
          type: 'string',
          enum: [
            'manual',
            'link',
            'llm_capture',
            'uploaded_md',
            'converted_pdf',
            'converted_doc',
            'converted_video',
            'selected_text',
          ],
          description: 'Provenance of the text (single mode with content only)',
        },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', minLength: 1, maxLength: 500000 },
              url: { type: 'string', format: 'uri' },
              title: { type: 'string', maxLength: 500 },
            },
            additionalProperties: false,
          },
          minItems: 1,
          maxItems: 25,
        },
      },
      additionalProperties: false,
    },
    mutates: false,
  },
  {
    name: 'stacklist_create_stack',
    upstreamName: 'create_stack',
    description:
      'Create a stack. With a workspaceId you own or administer, it is created in that workspace only. Otherwise it is created in your default workspace (and added to workspaceId too, if you are a member there). New stacks are NOT shown on a profile: use manage_featured_stacks to feature one. Give it a specific, front-loaded name and notes saying what it holds and for whom.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 255 },
        notes: { type: 'string', maxLength: 1000 },
        privacy: { type: 'string', enum: ['private', 'public'], default: 'private' },
        category: {
          type: 'string',
          enum: [
            'travel',
            'food',
            'products',
            'places',
            'books',
            'movies',
            'music',
            'wellness',
            'business',
            'finance',
            'fashion',
            'beauty',
            'home',
            'parenting',
            'education',
            'technology',
            'sports',
            'gaming',
            'arts',
            'events',
            'diy',
            'fitness',
            'podcast',
            'pets',
          ],
        },
        imageUrl: { type: 'string', format: 'uri' },
        workspaceId: { type: 'string', format: 'uuid' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: false,
  },
  {
    name: 'stacklist_update_stack',
    upstreamName: 'update_stack',
    description:
      "Update a stack's name, notes, privacy, category, image, cards, hero, Featured card or header buttons. Only provided fields change. Stacks have no tags: tags live on cards, so set them with update_card (tags) or auto_tag_cards.\n\n`cardIds` REPLACES the card list with exactly these ids, in order. Leaving out a card the stack holds saves nothing: CONFIRM_REMOVE_REQUIRED with metadata.removedCardIds; add them back or pass confirmRemoveCards: true. remove_cards deletes cards everywhere. For metadata only, OMIT cardIds; `cardIds: []` removes every card and needs confirmClearCards: true.\n\nMaking a Public stack private also turns off its share link and unfeatures it everywhere (PRIVACY_CHANGE_UNSUPPORTED where this server can't; nothing changes).\n\n`heroCardId` and `featuredCardId` take the `id` of a card in this stack or in cardIds; null clears. `headerButtons`: the public header's CTA buttons. Profile featuring: manage_featured_stacks. Rules: get_help topic \"stacks\".",
    inputSchema: {
      type: 'object',
      properties: {
        stackId: { type: 'string', format: 'uuid' },
        name: { type: 'string', minLength: 1, maxLength: 255 },
        notes: { type: 'string', maxLength: 1000 },
        privacy: { type: 'string', enum: ['private', 'public'] },
        category: { type: 'string', maxLength: 100 },
        imageUrl: { type: 'string', format: 'uri' },
        cardIds: { type: 'array', items: { type: 'string', format: 'uuid' }, maxItems: 5000 },
        confirmClearCards: { type: 'boolean' },
        confirmRemoveCards: { type: 'boolean' },
        heroCardId: { anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }] },
        featuredCardId: { anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }] },
        headerButtons: {
          anyOf: [
            {
              type: 'object',
              properties: {
                customButtonsEnabled: { type: 'boolean' },
                buttons: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string', minLength: 1, maxLength: 30 },
                      destination: {
                        anyOf: [
                          {
                            type: 'object',
                            properties: {
                              kind: { type: 'string', const: 'website' },
                              url: { type: 'string', format: 'uri' },
                            },
                            required: ['kind', 'url'],
                            additionalProperties: false,
                          },
                          {
                            type: 'object',
                            properties: {
                              kind: { type: 'string', const: 'email' },
                              email: { type: 'string', format: 'email', maxLength: 320 },
                            },
                            required: ['kind', 'email'],
                            additionalProperties: false,
                          },
                          {
                            type: 'object',
                            properties: {
                              kind: { type: 'string', const: 'phone' },
                              phone: { type: 'string', minLength: 3, maxLength: 30 },
                            },
                            required: ['kind', 'phone'],
                            additionalProperties: false,
                          },
                        ],
                      },
                    },
                    required: ['label', 'destination'],
                    additionalProperties: false,
                  },
                  maxItems: 2,
                },
              },
              required: ['customButtonsEnabled', 'buttons'],
              additionalProperties: false,
            },
            { type: 'null' },
          ],
          description: 'First is primary; null clears.',
        },
      },
      required: ['stackId'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: true,
  },
  {
    name: 'stacklist_delete_stack',
    upstreamName: 'delete_stack',
    description:
      'Soft-delete a stack (owner or workspace admin only). Its cards are NOT deleted; to delete cards, use remove_cards. TWO-STEP CONFIRM: without `confirmed: true` nothing is deleted; CONFIRM_REQUIRED returns the stack name and card count. Relay it, wait for an explicit yes, then call again with confirmed: true (or at once if the user already clearly asked to delete this stack). Pass the stack\'s `id`, NOT `stack_id`. Of two same-named stacks, keep the one with `workspaces`. Why: get_help topic "stacks".',
    inputSchema: {
      type: 'object',
      properties: {
        stackId: { type: 'string', format: 'uuid' },
        confirmed: { type: 'boolean', description: 'Must be true to delete (two-step confirm).' },
      },
      required: ['stackId'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: true,
  },
  {
    name: 'stacklist_add_cards',
    upstreamName: 'add_cards',
    description:
      'Add up to 10 cards by URL, in your order; title, notes and image are auto-extracted. Options: get_help topic "cards". PARTIAL_FAILURE is NOT a failed call: data.cardIds saved, data.failedCards did not; retry only the failed URLs. Only ALL_CARDS_FAILED means nothing was saved. Dead URLs come back in data.unreachableUrls; never invent URLs. Give each card a title and a one-line note (what AI answer engines cite).',
    inputSchema: {
      type: 'object',
      properties: {
        cards: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              url: { type: 'string', format: 'uri' },
              title: { type: 'string', maxLength: 500 },
              notes: { type: 'string', maxLength: 2000 },
              imageUrl: { type: 'string', format: 'uri' },
              tags: { type: 'array', items: { type: 'string', maxLength: 50 }, maxItems: 20 },
              skipEnrichment: { type: 'boolean' },
              skipTextEnrichment: {
                type: 'boolean',
                description: 'Keep your text, fill only empty fields; still fetch the image.',
              },
              aco: {
                type: 'object',
                additionalProperties: {},
                description:
                  'ACO from a prior enrich call; ignored unless its source_url matches url.',
              },
            },
            required: ['url'],
            additionalProperties: false,
          },
          minItems: 1,
          maxItems: 10,
        },
        stackIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
        skipUrlValidation: {
          type: 'boolean',
          description: 'Skip the reachability check (only for a URL the user gave verbatim).',
        },
      },
      required: ['cards'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: false,
  },
  {
    name: 'stacklist_save_to_stacklist',
    upstreamName: 'save_to_stacklist',
    description:
      'Save something as a NEW card: notes, a markdown document, AI-written research or summary, or a link. Enriched automatically; never changes existing content. Use it when the user says "save", "remember", "keep" or "pin this", or shares a URL to keep. For AI output pass only that output as content (never the conversation) and set `model`. Not for previews (enrich), batches (save_markdown_batch or add_cards) or edits (update_card). Exactly one source: content, content_url, url or file_path. More: get_help topic "cards".',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', minLength: 1, maxLength: 500000 },
        file_path: {
          type: 'string',
          minLength: 1,
          description: 'Local markdown file (local server only).',
        },
        content_url: {
          type: 'string',
          format: 'uri',
          description: 'HTTPS URL of markdown to fetch.',
        },
        file_name: {
          type: 'string',
          maxLength: 255,
          pattern: '\\.(md|markdown)$',
          description: 'Save as an uploaded .md file, not a typed note.',
        },
        url: { type: 'string', format: 'uri' },
        title: { type: 'string', maxLength: 500 },
        tags: { type: 'array', items: { type: 'string', maxLength: 50 }, maxItems: 20 },
        stackIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
        skip_enrichment: { type: 'boolean', default: false },
        aco: {
          type: 'object',
          additionalProperties: {},
          description: 'ACO from a prior enrich call.',
        },
        model: { type: 'string', minLength: 1, description: 'The model that wrote the content.' },
        format: {
          type: 'string',
          enum: ['full', 'summary'],
          description: 'With model: "summary" if you condensed it.',
        },
        platform: { type: 'string', description: 'With model: the AI app (e.g. "ChatGPT").' },
        threadId: { type: 'string', description: 'With model: source thread id.' },
      },
      additionalProperties: false,
    },
    mutates: true,
    destructive: false,
  },
  {
    name: 'stacklist_save_markdown_batch',
    upstreamName: 'save_markdown_batch',
    description:
      'Save up to 25 markdown documents as enriched cards. Each item has a title and exactly one of content, content_url (HTTPS) or file_path (local server only). Some items can fail while others save. More: get_help topic "cards".',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', minLength: 1, maxLength: 500 },
              content: { type: 'string', minLength: 1, maxLength: 500000 },
              file_path: { type: 'string', minLength: 1 },
              content_url: { type: 'string', format: 'uri' },
              file_name: {
                type: 'string',
                maxLength: 255,
                pattern: '\\.(md|markdown)$',
                description: 'Save as an uploaded .md file, not a typed note.',
              },
              tags: { type: 'array', items: { type: 'string', maxLength: 50 }, maxItems: 20 },
              stackIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
              aco: {
                type: 'object',
                additionalProperties: {},
                description:
                  'ACO from a prior enrich call; ignored unless its content_hash matches.',
              },
            },
            required: ['title'],
            additionalProperties: false,
          },
          minItems: 1,
          maxItems: 25,
        },
        skip_enrichment: {
          type: 'boolean',
          default: false,
          description: 'Skip enrichment for every item.',
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: false,
  },
  {
    name: 'stacklist_upload_file_card',
    upstreamName: 'upload_file_card',
    description:
      'Create a card from a FILE at a URL (pdf, docx, png/jpg, mp4/mov), hosted on Stacklist like an upload. Box, Dropbox and Google Drive share links work when downloads are enabled; other URLs must point at the file. Max 25MB for pdf/docx. For web pages use add_cards.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', format: 'uri' },
        title: { type: 'string', maxLength: 255 },
        fileName: {
          type: 'string',
          maxLength: 255,
          description: 'Override the file name; must carry the extension.',
        },
        stackIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
        tags: { type: 'array', items: { type: 'string', maxLength: 50 }, maxItems: 20 },
        skipEnrichment: { type: 'boolean' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: false,
  },
  {
    name: 'stacklist_update_card',
    upstreamName: 'update_card',
    description:
      'Update card metadata (title, notes, website, image, tags, header buttons). Idempotent: safe to retry. Only provided fields are changed. For an ARTICLE card, notes is the deck (subtitle).',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', format: 'uuid' },
        title: { type: 'string', minLength: 1, maxLength: 500 },
        notes: {
          type: 'string',
          maxLength: 2000,
          description: 'For an ARTICLE card: the deck, the subtitle under the title.',
        },
        website: { type: 'string', format: 'uri' },
        imageUrl: {
          type: 'string',
          format: 'uri',
          description: "Copied to the Stacklist CDN; the reply's image.coverUrl is what renders.",
        },
        tags: { type: 'array', items: { type: 'string', maxLength: 50 }, maxItems: 20 },
        headerButtons: {
          anyOf: [
            {
              type: 'object',
              properties: {
                customButtonsEnabled: { type: 'boolean' },
                buttons: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string', minLength: 1, maxLength: 30 },
                      destination: {
                        anyOf: [
                          {
                            type: 'object',
                            properties: {
                              kind: { type: 'string', const: 'website' },
                              url: { type: 'string', format: 'uri' },
                            },
                            required: ['kind', 'url'],
                            additionalProperties: false,
                          },
                          {
                            type: 'object',
                            properties: {
                              kind: { type: 'string', const: 'email' },
                              email: { type: 'string', format: 'email', maxLength: 320 },
                            },
                            required: ['kind', 'email'],
                            additionalProperties: false,
                          },
                          {
                            type: 'object',
                            properties: {
                              kind: { type: 'string', const: 'phone' },
                              phone: { type: 'string', minLength: 3, maxLength: 30 },
                            },
                            required: ['kind', 'phone'],
                            additionalProperties: false,
                          },
                        ],
                      },
                    },
                    required: ['label', 'destination'],
                    additionalProperties: false,
                  },
                  maxItems: 2,
                },
              },
              required: ['customButtonsEnabled', 'buttons'],
              additionalProperties: false,
            },
            { type: 'null' },
          ],
          description: 'CTA buttons (max 2, first is primary); null clears.',
        },
        refresh_enrichment: {
          type: 'boolean',
          description: 'Re-run enrichment (automatic when website changes).',
        },
      },
      required: ['cardId'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: true,
  },
  {
    name: 'stacklist_set_related_cards',
    upstreamName: 'set_related_cards',
    description:
      'Replace the ordered related cards shown on a card you own (max 20). Targets must be cards you can see.',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', format: 'uuid' },
        targetIds: {
          type: 'array',
          items: { type: 'string', format: 'uuid' },
          maxItems: 20,
          description: 'Related cardIds in display order; [] clears.',
        },
      },
      required: ['cardId', 'targetIds'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: true,
  },
  {
    name: 'stacklist_remove_cards',
    upstreamName: 'remove_cards',
    description:
      'Soft-delete cards by id (max 100). GLOBAL: each card leaves every stack and workspace it is in, permanently. To remove a stack but keep its cards, use delete_stack. TWO-STEP CONFIRM: without `confirmed: true` nothing is deleted; CONFIRM_REQUIRED names the cards. Relay it, wait for an explicit yes, then call again with confirmed: true (or at once if the user already clearly asked to delete these cards).',
    inputSchema: {
      type: 'object',
      properties: {
        cardIds: {
          type: 'array',
          items: { type: 'string', format: 'uuid' },
          minItems: 1,
          maxItems: 100,
        },
        confirmed: { type: 'boolean', description: 'Must be true to delete (two-step confirm).' },
      },
      required: ['cardIds'],
      additionalProperties: false,
    },
    mutates: true,
    destructive: true,
  },
  {
    name: 'stacklist_enrich_card_images',
    upstreamName: 'enrich_card_images',
    description:
      "Give imageless cards their page's og:image, copied to the Stacklist CDN (max 15 per batch); force=true replaces existing images. To set a specific image, use update_card with imageUrl.",
    inputSchema: {
      type: 'object',
      properties: {
        cardIds: { type: 'array', items: { type: 'string', format: 'uuid' }, maxItems: 15 },
        stackId: { type: 'string', format: 'uuid' },
        stackName: { type: 'string' },
        force: { type: 'boolean', default: false },
      },
      additionalProperties: false,
    },
    mutates: true,
    destructive: true,
  },
];

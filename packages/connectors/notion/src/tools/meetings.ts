/** Meeting notes and Notion Calendar. */

import type { ConnectorToolSpec } from '@roster/connector-sdk';
import { closed, open } from '../schema';

export const meetingsTools: ConnectorToolSpec[] = [
  {
    name: 'notion_query_meeting_notes',
    upstreamName: 'notion-query-meeting-notes',
    description: "Find this person's meeting notes, by date, attendees or title.",
    inputSchema: open({
      filter: {
        description:
          'Meeting note filter reference.\n\nTitle keyword searching uses a filter on property "title" (for example, string_contains). Returns up to 50 rows of matching meeting notes.\n\nFilterable properties:\n- "title" (text) — meeting title\n- "attendees" (person) — meeting attendees\n- "created_time" (date) — when the meeting note was created\n- "created_by" (person) — who created the meeting note\n- "last_edited_time" (date) — when the meeting note was last edited\n- "last_edited_by" (person) — who last edited the meeting note\n\n\nCombinator filters use "filters" (not "operands"): { "operator": "and" | "or", "filters": [ ... ] }\n\nDate filtering (recommended default: date_is_within):\n- Prefer "date_is_within" for relative windows like "past N days/weeks/months".\n- Relative (common): { type: "relative", value: "the_past_week" | "the_past_month" | "this_week" }\n- Relative (custom): { type: "relative", value: "custom", direction: "past" | "future", unit: "day" | "week" | "month" | "year", count: <number> }\n- Exact range: { type: "exact", value: { type: "daterange", start_date: "YYYY-MM-DD", end_date: "YYYY-MM-DD" } }\n- Single-date operators ("date_is", "date_is_before", "date_is_after", "date_is_on_or_before", "date_is_on_or_after"):\n- Exact: { type: "exact", value: { type: "date", start_date: "YYYY-MM-DD" } }\n- Relative shortcuts: today | tomorrow | yesterday | one_week_ago | one_week_from_now | one_month_ago | one_month_from_now\n\n\nTitle keyword filtering (OR vs AND):\n- Use OR ("operator": "or") when unsure or for broad discovery.\n- Use AND ("operator": "and") when the user is specific and you want to narrow results.\n- Break multi-word phrases into individual terms and filter on each term separately.\n\n\nExamples:\n- Past week: <example>{"operator":"and","filters":[{"property":"created_time","filter":{"operator":"date_is_within","value":{"type":"relative","value":"the_past_week"}}}]}</example>\n- Past 3 days: <example>{"operator":"and","filters":[{"property":"created_time","filter":{"operator":"date_is_within","value":{"type":"relative","value":"custom","direction":"past","unit":"day","count":3}}}]}</example>\n- Exact date range: <example>{"operator":"and","filters":[{"property":"created_time","filter":{"operator":"date_is_within","value":{"type":"exact","value":{"type":"daterange","start_date":"2025-01-01","end_date":"2025-12-31"}}}}]}</example>\n- Created after a date: <example>{"operator":"and","filters":[{"property":"created_time","filter":{"operator":"date_is_after","value":{"type":"exact","value":{"type":"date","start_date":"2025-06-01"}}}}]}</example>\n- Specific attendee: <example>{"operator":"and","filters":[{"property":"attendees","filter":{"operator":"person_contains","value":[{"type":"exact","value":{"table":"notion_user","id":"<user-id>"}}]}}]}</example>\n- Attendee since a date: <example>{"operator":"and","filters":[{"property":"created_time","filter":{"operator":"date_is_on_or_after","value":{"type":"exact","value":{"type":"date","start_date":"2025-01-01"}}}},{"property":"attendees","filter":{"operator":"person_contains","value":[{"type":"exact","value":{"table":"notion_user","id":"<user-id>"}}]}}]}</example>\n- Title contains both terms: <example>{"operator":"and","filters":[{"property":"title","filter":{"operator":"string_contains","value":{"type":"exact","value":"design"}}},{"property":"title","filter":{"operator":"string_contains","value":{"type":"exact","value":"review"}}}]}</example>\n- Title contains either term: <example>{"operator":"or","filters":[{"property":"title","filter":{"operator":"string_contains","value":{"type":"exact","value":"standup"}}},{"property":"title","filter":{"operator":"string_contains","value":{"type":"exact","value":"sync"}}}]}</example>',
        type: 'object',
        properties: {
          operator: {
            type: 'string',
            enum: ['and', 'or'],
            description: 'Operator for combinator filters.',
          },
          filters: {
            description: 'Nested filters; each may be a combinator (and/or) or property filter.',
            maxItems: 100,
            type: 'array',
            items: {
              anyOf: [
                {
                  $ref: '#/$defs/meetingNotesPropertyFilter',
                },
                {
                  type: 'object',
                  properties: {
                    operator: {
                      type: 'string',
                      enum: ['and', 'or'],
                      description: 'Whether every child must match, or any of them.',
                    },
                    filters: {
                      maxItems: 100,
                      type: 'array',
                      items: {
                        $ref: '#/$defs/meetingNotesPropertyFilter',
                      },
                      description:
                        'The conditions in this group. A group with no conditions matches nothing, so send at least one.',
                    },
                  },
                  required: ['operator', 'filters'],
                  additionalProperties: false,
                },
              ],
            },
          },
        },
        required: ['operator'],
      },
    }),
    mutates: false,
  },
  {
    name: 'notion_create_meeting_note',
    upstreamName: 'notion-create-meeting-note',
    description: 'Create a meeting note, optionally linked to a calendar event.',
    mutates: true,
    destructive: false,
    inputSchema: closed({
      parent: {
        description:
          "Where to file the meeting note. Pass only when the user names a destination; omit it to use the user's default meeting notes database. Pass a page to append the meeting note to the page content.",
        anyOf: [
          {
            type: 'object',
            properties: {
              type: {
                type: 'string',
                enum: ['user'],
                description: 'Parent type.',
              },
              url: {
                type: 'string',
                description: 'URL of the user.',
              },
            },
            required: ['type', 'url'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              type: {
                type: 'string',
                enum: ['page'],
                description: 'Parent type.',
              },
              url: {
                type: 'string',
                description: 'URL of the page.',
              },
            },
            required: ['type', 'url'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              type: {
                type: 'string',
                enum: ['dataSource'],
                description: 'Parent type.',
              },
              url: {
                type: 'string',
                description: 'URL of the data source.',
              },
            },
            required: ['type', 'url'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              type: {
                type: 'string',
                enum: ['teamspace'],
                description: 'Parent type.',
              },
              url: {
                type: 'string',
                description: 'URL of the teamspace.',
              },
            },
            required: ['type', 'url'],
            additionalProperties: false,
          },
        ],
      },
      title: {
        description: 'Meeting note title.',
        type: 'string',
      },
      content: {
        description:
          "The meeting note's Notes, in Notion Markdown (tool-docs://notion/notion-markdown.md). Do not wrap them in <meeting-notes> tags.",
        type: 'string',
      },
      calendarEvent: {
        description:
          'The calendar event to link the meeting note to. Copy calendar and eventId from the event returned by calendar tools.',
        type: 'object',
        properties: {
          calendar: {
            type: 'object',
            properties: {
              accountId: {
                type: 'string',
                description: 'ID of the calendar account.',
              },
              calendarId: {
                type: 'string',
                description: 'ID of the calendar.',
              },
            },
            required: ['accountId', 'calendarId'],
            additionalProperties: false,
            description: 'The calendar the event belongs to.',
          },
          eventId: {
            type: 'string',
            description: 'ID of the event.',
          },
        },
        required: ['calendar', 'eventId'],
        additionalProperties: false,
      },
    }),
  },
  {
    name: 'notion_link_meeting_note_to_calendar_event',
    upstreamName: 'notion-link-meeting-note-to-calendar-event',
    description: 'Link a meeting note to a calendar event.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        meetingNote: {
          type: 'string',
          description: 'URL of the existing full-page meeting note to link.',
        },
        calendarEvent: {
          description:
            'The calendar event to link the meeting note to. Copy calendar and eventId from the event returned by calendar tools.',
          type: 'object',
          properties: {
            calendar: {
              type: 'object',
              properties: {
                accountId: {
                  type: 'string',
                  description: 'ID of the calendar account.',
                },
                calendarId: {
                  type: 'string',
                  description: 'ID of the calendar.',
                },
              },
              required: ['accountId', 'calendarId'],
              additionalProperties: false,
              description: 'The calendar the event belongs to.',
            },
            eventId: {
              type: 'string',
              description: 'ID of the event.',
            },
          },
          required: ['calendar', 'eventId'],
          additionalProperties: false,
        },
      },
      ['meetingNote', 'calendarEvent'],
    ),
  },
  {
    name: 'notion_convert_to_meetings_database',
    upstreamName: 'notion-convert-to-meetings-database',
    description: 'Turn a database into a Meetings database, so its rows can be meeting notes.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        databaseUrl: {
          type: 'string',
          minLength: 1,
          description: 'URL of the database to convert, or of its data source or one of its views.',
        },
        dateProperty: {
          description: 'Name of an existing date property to use as the meeting date.',
          type: 'string',
          minLength: 1,
        },
        attendeesProperty: {
          description: 'Name of an existing person property to use as the meeting attendees.',
          type: 'string',
          minLength: 1,
        },
      },
      ['databaseUrl'],
    ),
  },
  {
    name: 'notion_calendar_list_calendars',
    upstreamName: 'notion-calendar-list-calendars',
    description: "List the calendars connected to this person's Notion Calendar.",
    inputSchema: open({
      onlyAccountEmails: {
        description:
          "Return only accounts linked to these email addresses. Useful to get calendars from a work account only for example. Do not specify if you are interested in getting the whole picture of someone's agenda across work and personal accounts.",
        type: 'array',
        items: {
          type: 'string',
        },
      },
    }),
    mutates: false,
  },
  {
    name: 'notion_calendar_list_events',
    upstreamName: 'notion-calendar-list-events',
    description: "List this person's events in a time range.",
    inputSchema: open(
      {
        timeMin: {
          type: 'string',
          description: 'Start of the time range, as an ISO 8601 date-time.',
        },
        timeMax: {
          type: 'string',
          description: 'End of the time range, as an ISO 8601 date-time.',
        },
        timeZone: {
          type: 'string',
          description: 'Date-times of returned events will be expressed in this time-zone',
        },
        includeDeclinedInvites: {
          description: 'Whether to include event invites the user has declined',
          type: 'boolean',
        },
      },
      ['timeMin', 'timeMax', 'timeZone'],
    ),
    mutates: false,
  },
  {
    name: 'notion_calendar_list_coworkers_events',
    upstreamName: 'notion-calendar-list-coworkers-events',
    description: "List coworkers' events in a time range.",
    inputSchema: open(
      {
        coworkerEmails: {
          description: 'Emails of relevant coworkers',
          type: 'array',
          items: {
            type: 'string',
          },
        },
        timeMin: {
          type: 'string',
          description: 'Start of the time range, as an ISO 8601 date-time.',
        },
        timeMax: {
          type: 'string',
          description: 'End of the time range, as an ISO 8601 date-time.',
        },
        timeZone: {
          type: 'string',
          description: 'Date-times of returned events will be expressed in this time-zone',
        },
      },
      ['coworkerEmails', 'timeMin', 'timeMax', 'timeZone'],
    ),
    mutates: false,
  },
  {
    name: 'notion_calendar_list_calendar_resources',
    upstreamName: 'notion-calendar-list-calendar-resources',
    description: 'Find rooms and other resources free at given times.',
    inputSchema: open(
      {
        timeSlots: {
          description:
            'Specific time slots to check. Returns available resources for each time slot independently.',
          minItems: 1,
          type: 'array',
          items: {
            type: 'object',
            properties: {
              startAt: {
                type: 'string',
                description: 'Start of the time slot to check, as an ISO 8601 date-time.',
              },
              endAt: {
                type: 'string',
                description: 'End of the time slot to check, as an ISO 8601 date-time.',
              },
            },
            required: ['startAt', 'endAt'],
            additionalProperties: false,
          },
        },
        minCapacity: {
          type: 'integer',
          exclusiveMinimum: 0,
          description:
            'Minimum room capacity (number of people). MUST include the meeting organizer/user themselves in the count. For a 1-on-1, pass 2. For a meeting with N invitees besides the user, pass N+1.',
        },
        maxCount: {
          description: 'Maximum number of resources to return per time slot (default: 20, max: 40)',
          type: 'integer',
          exclusiveMinimum: 0,
          maximum: 40,
        },
        ignoreWorkingLocation: {
          description:
            "If true, do not narrow rooms to the user's working-location building for this day. Set this when the user is explicitly asking about rooms in a different office (e.g. for a visiting team).",
          type: 'boolean',
        },
        timeZone: {
          type: 'string',
          description: 'Date-times of returned events will be expressed in this time-zone',
        },
        calendar: {
          description:
            'Calendar of the event the rooms will be attached to. Rooms are scoped to a single account.',
          type: 'object',
          properties: {
            accountId: {
              type: 'string',
              description: 'Account that owns the target calendar.',
            },
            calendarId: {
              type: 'string',
              description: 'Target calendar identifier within the account.',
            },
          },
          required: ['accountId', 'calendarId'],
          additionalProperties: false,
        },
      },
      ['timeSlots', 'minCapacity', 'timeZone'],
    ),
    mutates: false,
  },
  {
    name: 'notion_calendar_list_contacts',
    upstreamName: 'notion-calendar-list-contacts',
    description: 'Find calendar contacts by name or email.',
    inputSchema: open({
      queries: {
        description:
          'Optional search queries to filter contacts by name or email. Results matching any query are included.',
        maxItems: 50,
        type: 'array',
        items: {
          type: 'string',
        },
      },
    }),
    mutates: false,
  },
  {
    name: 'notion_calendar_create_events',
    upstreamName: 'notion-calendar-create-events',
    description: 'Create calendar events. Attendees are invited.',
    mutates: true,
    destructive: false,
    inputSchema: closed(
      {
        timeZone: {
          type: 'string',
          description: 'Date-times of returned events will be expressed in this time-zone',
        },
        events: {
          description: 'Events to create.',
          maxItems: 50,
          type: 'array',
          items: {
            type: 'object',
            properties: {
              summary: {
                type: 'string',
                minLength: 1,
                description: 'Title of the event.',
              },
              description: {
                description: 'Description of the event.',
                type: 'string',
              },
              location: {
                description:
                  'Physical location where the event takes place, or remote conference link/info.',
                type: 'string',
              },
              recurrenceRules: {
                description:
                  "Recurrence rules in RRULE format (e.g., ['RRULE:FREQ=WEEKLY;COUNT=10']). Can also include EXDATE for exception dates (e.g., ['RRULE:FREQ=WEEKLY;COUNT=10', 'EXDATE:2026-03-24T13:00:00']).",
                type: 'array',
                items: {
                  type: 'string',
                },
              },
              period: {
                anyOf: [
                  {
                    type: 'object',
                    properties: {
                      type: {
                        type: 'string',
                        enum: ['DATE'],
                        description: 'Whether the event period uses all-day dates or date-times.',
                      },
                      start: {
                        type: 'object',
                        properties: {
                          date: {
                            type: 'string',
                            format: 'date',
                            pattern:
                              '^(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))$',
                            description: 'Date in ISO 8601 format (no time)',
                          },
                        },
                        required: ['date'],
                        additionalProperties: false,
                        description: 'Start of the event.',
                      },
                      end: {
                        type: 'object',
                        properties: {
                          date: {
                            type: 'string',
                            format: 'date',
                            pattern:
                              '^(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))$',
                            description: 'Date in ISO 8601 format (no time)',
                          },
                        },
                        required: ['date'],
                        additionalProperties: false,
                        description: 'End of the event.',
                      },
                    },
                    required: ['type', 'start', 'end'],
                    additionalProperties: false,
                    description:
                      'A date-only period, denoting an all-day event. Property `type` must be set to the exact string "DATE"',
                  },
                  {
                    type: 'object',
                    properties: {
                      type: {
                        type: 'string',
                        enum: ['DATE_TIME'],
                        description: 'Whether the event period uses all-day dates or date-times.',
                      },
                      start: {
                        type: 'object',
                        properties: {
                          dateTime: {
                            type: 'string',
                            description:
                              'Date-time in ISO 8601 format, in UTC (ending with Z), or with TZ offset, or without TZ offset if `timeZone` is specified in which case will be interpreted as local time in that timeZone',
                          },
                          timeZone: {
                            description: 'IANA time zone for the event start date-time.',
                            type: 'string',
                          },
                        },
                        required: ['dateTime'],
                        additionalProperties: false,
                        description: 'Start of the event.',
                      },
                      end: {
                        type: 'object',
                        properties: {
                          dateTime: {
                            type: 'string',
                            description:
                              'Date-time in ISO 8601 format, in UTC (ending with Z), or with TZ offset, or without TZ offset if `timeZone` is specified in which case will be interpreted as local time in that timeZone',
                          },
                          timeZone: {
                            description: 'IANA time zone for the event end date-time.',
                            type: 'string',
                          },
                        },
                        required: ['dateTime'],
                        additionalProperties: false,
                        description: 'End of the event.',
                      },
                    },
                    required: ['type', 'start', 'end'],
                    additionalProperties: false,
                    description:
                      'A date-time period, denoting an time-bound event (can span multiple days). Property `type` must be set to the exact string "DATE_TIME"',
                  },
                ],
                description: 'When the event is happening',
              },
              attendees: {
                description: 'Attendees to invite to the event',
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    email: {
                      type: 'string',
                      description: 'Email address of the attendee.',
                    },
                    displayName: {
                      description:
                        "Totally optional, provide only if you are sure of the attendee's name",
                      type: 'string',
                    },
                    isOptional: {
                      description:
                        'Set only if the user was explicit about an attendee not being required',
                      type: 'boolean',
                    },
                  },
                  required: ['email'],
                  additionalProperties: false,
                },
              },
              resources: {
                description:
                  'Resources (such as rooms) to invite to the event. Must be from the same account as `event.calendar`.',
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    email: {
                      description: 'Email address of the resource.',
                      type: 'string',
                    },
                    displayName: {
                      description: 'Display name of the resource.',
                      type: 'string',
                    },
                    isOptional: {
                      type: 'boolean',
                      description:
                        'Set only if the user was explicit about a resource not being required',
                    },
                  },
                  required: ['isOptional'],
                  additionalProperties: false,
                },
              },
              calendar: {
                description:
                  'Will create the event on the primary, default calendar if not specified.',
                type: 'object',
                properties: {
                  accountId: {
                    type: 'string',
                    description: 'Account that owns the target calendar.',
                  },
                  calendarId: {
                    type: 'string',
                    description: 'Target calendar identifier within the account.',
                  },
                },
                required: ['accountId', 'calendarId'],
                additionalProperties: false,
              },
              disableConferencing: {
                description: 'Whether to disable conferencing for this event.',
                type: 'boolean',
              },
            },
            required: ['summary', 'period'],
            additionalProperties: false,
          },
        },
      },
      ['timeZone', 'events'],
    ),
  },
  {
    name: 'notion_calendar_update_events',
    upstreamName: 'notion-calendar-update-events',
    description:
      'Change calendar events: time, attendees, recurrence, rooms or your RSVP. Attendees may be notified.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        timeZone: {
          type: 'string',
          description: 'Date-times of returned events will be expressed in this time-zone',
        },
        updates: {
          description: 'Event updates to apply.',
          maxItems: 50,
          type: 'array',
          items: {
            anyOf: [
              {
                type: 'object',
                properties: {
                  updateType: {
                    type: 'string',
                    enum: ['RSVP'],
                    description: 'Must be set to the exact string "RSVP" in upper case.',
                  },
                  event: {
                    type: 'object',
                    properties: {
                      calendar: {
                        type: 'object',
                        properties: {
                          accountId: {
                            type: 'string',
                            description: 'Account that owns the event calendar.',
                          },
                          calendarId: {
                            type: 'string',
                            description: 'Event calendar identifier within the account.',
                          },
                        },
                        required: ['accountId', 'calendarId'],
                        additionalProperties: false,
                        description: 'Calendar containing the event.',
                      },
                      eventId: {
                        type: 'string',
                        description: 'Identifier of the event to update.',
                      },
                      eventSummary: {
                        description: 'Optional summary of the event, used by agent UI.',
                        type: 'string',
                      },
                    },
                    required: ['calendar', 'eventId'],
                    additionalProperties: false,
                    description: 'Event to update.',
                  },
                  rsvp: {
                    type: 'object',
                    properties: {
                      responseStatus: {
                        type: 'string',
                        enum: ['needsAction', 'accepted', 'declined', 'tentative'],
                        description: "The calendar user's RSVP status",
                      },
                      comment: {
                        description: 'Optional comment accompanying the RSVP.',
                        type: 'string',
                      },
                    },
                    required: ['responseStatus'],
                    additionalProperties: false,
                    description: 'RSVP update to apply to the event.',
                  },
                },
                required: ['updateType', 'event', 'rsvp'],
                additionalProperties: false,
              },
              {
                type: 'object',
                properties: {
                  updateType: {
                    type: 'string',
                    enum: ['UPDATE'],
                    description: 'Must be set to the exact string "UPDATE" in upper case.',
                  },
                  event: {
                    type: 'object',
                    properties: {
                      calendar: {
                        type: 'object',
                        properties: {
                          accountId: {
                            type: 'string',
                            description: 'Account that owns the event calendar.',
                          },
                          calendarId: {
                            type: 'string',
                            description: 'Event calendar identifier within the account.',
                          },
                        },
                        required: ['accountId', 'calendarId'],
                        additionalProperties: false,
                        description: 'Calendar containing the event.',
                      },
                      eventId: {
                        type: 'string',
                        description: 'Identifier of the event to update.',
                      },
                      eventSummary: {
                        description: 'Optional summary of the event, used by agent UI.',
                        type: 'string',
                      },
                    },
                    required: ['calendar', 'eventId'],
                    additionalProperties: false,
                    description: 'Event to update.',
                  },
                  update: {
                    type: 'object',
                    properties: {
                      summary: {
                        description: 'Updated title of the event.',
                        type: 'string',
                        minLength: 1,
                      },
                      description: {
                        description: 'Updated description of the event.',
                        type: 'string',
                      },
                      location: {
                        description:
                          'Physical location where the event takes place, or remote conference link/info.',
                        type: 'string',
                      },
                      recurrenceRules: {
                        description:
                          "Recurrence rules in RRULE format (e.g., ['RRULE:FREQ=WEEKLY;COUNT=10']). Can also include EXDATE for exception dates (e.g., ['RRULE:FREQ=WEEKLY;COUNT=10', 'EXDATE:2026-03-24T13:00:00']).",
                        type: 'array',
                        items: {
                          type: 'string',
                        },
                      },
                      period: {
                        description: 'When the event is happening',
                        anyOf: [
                          {
                            type: 'object',
                            properties: {
                              type: {
                                type: 'string',
                                enum: ['DATE'],
                                description:
                                  'Whether the updated event period uses all-day dates or date-times.',
                              },
                              start: {
                                type: 'object',
                                properties: {
                                  date: {
                                    type: 'string',
                                    format: 'date',
                                    pattern:
                                      '^(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))$',
                                    description: 'Date in ISO 8601 format (no time)',
                                  },
                                },
                                required: ['date'],
                                additionalProperties: false,
                                description: 'Updated start of the event.',
                              },
                              end: {
                                type: 'object',
                                properties: {
                                  date: {
                                    type: 'string',
                                    format: 'date',
                                    pattern:
                                      '^(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))$',
                                    description: 'Date in ISO 8601 format (no time)',
                                  },
                                },
                                required: ['date'],
                                additionalProperties: false,
                                description: 'Updated end of the event.',
                              },
                            },
                            required: ['type', 'start', 'end'],
                            additionalProperties: false,
                            description:
                              'A date-only period, denoting an all-day event. Property `type` must be set to the exact string "DATE"',
                          },
                          {
                            type: 'object',
                            properties: {
                              type: {
                                type: 'string',
                                enum: ['DATE_TIME'],
                                description:
                                  'Whether the updated event period uses all-day dates or date-times.',
                              },
                              start: {
                                type: 'object',
                                properties: {
                                  dateTime: {
                                    type: 'string',
                                    description:
                                      'Date-time in ISO 8601 format, in UTC (ending with Z), or with TZ offset, or without TZ offset if `timeZone` is specified in which case will be interpreted as local time in that timeZone',
                                  },
                                  timeZone: {
                                    description:
                                      'IANA time zone for the updated event start date-time.',
                                    type: 'string',
                                  },
                                },
                                required: ['dateTime'],
                                additionalProperties: false,
                                description: 'Updated start of the event.',
                              },
                              end: {
                                type: 'object',
                                properties: {
                                  dateTime: {
                                    type: 'string',
                                    description:
                                      'Date-time in ISO 8601 format, in UTC (ending with Z), or with TZ offset, or without TZ offset if `timeZone` is specified in which case will be interpreted as local time in that timeZone',
                                  },
                                  timeZone: {
                                    description:
                                      'IANA time zone for the updated event end date-time.',
                                    type: 'string',
                                  },
                                },
                                required: ['dateTime'],
                                additionalProperties: false,
                                description: 'Updated end of the event.',
                              },
                            },
                            required: ['type', 'start', 'end'],
                            additionalProperties: false,
                            description:
                              'A date-time period, denoting an time-bound event (can span multiple days). Property `type` must be set to the exact string "DATE_TIME"',
                          },
                        ],
                      },
                      attendees: {
                        description: 'Updated list of attendees for the event',
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            email: {
                              type: 'string',
                              description: 'Email address of the attendee.',
                            },
                            displayName: {
                              description:
                                "Totally optional, provide only if you are sure of the attendee's name",
                              type: 'string',
                            },
                            isOptional: {
                              description:
                                'Set only if the user was explicit about an attendee not being required',
                              type: 'boolean',
                            },
                          },
                          required: ['email'],
                          additionalProperties: false,
                        },
                      },
                      resources: {
                        description:
                          'Updated list of resources (such as rooms) for the event. Must be from the same account as `event.calendar`.',
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            email: {
                              description: 'Email address of the resource.',
                              type: 'string',
                            },
                            displayName: {
                              description: 'Display name of the resource.',
                              type: 'string',
                            },
                            isOptional: {
                              type: 'boolean',
                              description:
                                'Set only if the user was explicit about a resource not being required',
                            },
                          },
                          required: ['isOptional'],
                          additionalProperties: false,
                        },
                      },
                      addConferencing: {
                        description:
                          "Whether to add conferencing to this event. Only adds conferencing if the event has attendees and doesn't already have conferencing.",
                        type: 'boolean',
                      },
                    },
                    additionalProperties: false,
                    description: 'Changes to apply to the event.',
                  },
                },
                required: ['updateType', 'event', 'update'],
                additionalProperties: false,
              },
            ],
          },
        },
      },
      ['timeZone', 'updates'],
    ),
  },
  {
    name: 'notion_calendar_cancel_events',
    upstreamName: 'notion-calendar-cancel-events',
    description: 'Cancel calendar events. Attendees may be notified.',
    mutates: true,
    destructive: true,
    inputSchema: closed(
      {
        events: {
          description: 'Events to cancel.',
          maxItems: 50,
          type: 'array',
          items: {
            type: 'object',
            properties: {
              calendar: {
                type: 'object',
                properties: {
                  accountId: {
                    type: 'string',
                    description: 'Account that owns the event calendar.',
                  },
                  calendarId: {
                    type: 'string',
                    description: 'Event calendar identifier within the account.',
                  },
                },
                required: ['accountId', 'calendarId'],
                additionalProperties: false,
                description: 'Calendar containing the event.',
              },
              eventId: {
                type: 'string',
                description: 'Identifier of the event to cancel.',
              },
              eventSummary: {
                description: 'Optional summary of the event, used by agent UI.',
                type: 'string',
              },
            },
            required: ['calendar', 'eventId'],
            additionalProperties: false,
          },
        },
      },
      ['events'],
    ),
  },
];

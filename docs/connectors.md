# Connectors

A connector lets Roster hold accounts for one app and forward the assistant's
calls to that app's own MCP server (for Gmail, to Google's Gmail API). Roster adds the account name, the stored
token, the approval step for writes, and nothing else: what comes back is the
provider's answer, passed through and never stored.

| App                       | Setup before first use                 | Accounts per install           |
| ------------------------- | -------------------------------------- | ------------------------------ |
| [Linear](#linear)         | None                                   | Any number, from any workspace |
| [Cloudflare](#cloudflare) | None                                   | Any number, from any login     |
| [Craft](#craft)           | None                                   | Any number, one per space      |
| [Notion](#notion)         | None                                   | Any number, one per workspace  |
| [ClickUp](#clickup)       | None                                   | Any number, one per login      |
| [Stacklist](#stacklist)   | None                                   | Any number, one per login      |
| [Gmail](#gmail)           | Create an OAuth client in Google Cloud | Any number (see the limits)    |

Tools marked **asks first** change something, so Roster shows you a prompt
naming the account and waits for your approval.

Every address below uses `https://roster.example.com` for the address of your
Roster. For a local install that is `http://127.0.0.1:8080`.

## Linear

Nothing to configure. Linear lets an app register itself, so Roster does that
the first time someone connects an account.

**Connect:** ask the assistant to connect a Linear account and give it a name.
Open the link, pick the workspace on Linear's page, approve.

| Tool                          | What it does                                                                          |            |
| ----------------------------- | ------------------------------------------------------------------------------------- | ---------- |
| `linear_list_issues`          | List or search issues by team, project, cycle, label, status, assignee or words       |            |
| `linear_get_issue`            | Get one issue by its identifier, such as `ENG-123`                                    |            |
| `linear_list_teams`           | List the teams the account can see                                                    |            |
| `linear_list_projects`        | List or search projects, by team, initiative, status, label or member                 |            |
| `linear_list_issue_statuses`  | List a team's workflow states, such as "In Review"                                    |            |
| `linear_list_documents`       | List or search documents                                                              |            |
| `linear_get_document`         | Read a document                                                                       |            |
| `linear_get_status_updates`   | Read project updates                                                                  |            |
| `linear_get_project`          | Read a project, with its milestones, members or resources                             |            |
| `linear_list_milestones`      | List a project's milestones                                                           |            |
| `linear_get_milestone`        | Read one milestone                                                                    |            |
| `linear_list_cycles`          | List a team's cycles, or the current one                                              |            |
| `linear_list_issue_labels`    | List issue labels                                                                     |            |
| `linear_list_users`           | List people, or find one by name or email                                             |            |
| `linear_list_comments`        | Read the comments on an issue, project, document or milestone                         |            |
| `linear_list_initiatives`     | List or search initiatives                                                            |            |
| `linear_get_initiative`       | Read an initiative, with its projects                                                 |            |
| `linear_list_project_labels`  | List project labels                                                                   |            |
| `linear_list_templates`       | List issue, project and document templates                                            |            |
| `linear_get_template`         | Read a template                                                                       |            |
| `linear_get_attachment`       | Read a file or link attached to an issue                                              |            |
| `linear_create_issue`         | Create an issue, already in a project, milestone, cycle or status, or from a template | asks first |
| `linear_update_issue`         | Change an issue: status, milestone, assignee, fields, links to other issues           | asks first |
| `linear_create_comment`       | Comment on an issue, project, initiative, document, milestone or update, or reply     | asks first |
| `linear_update_comment`       | Rewrite a comment                                                                     | asks first |
| `linear_delete_comment`       | Delete a comment                                                                      | asks first |
| `linear_create_status_update` | Post a project update, with its health                                                | asks first |
| `linear_update_status_update` | Change a posted update's text or health                                               | asks first |
| `linear_delete_status_update` | Delete a posted update                                                                | asks first |
| `linear_create_document`      | Create a document in a project, issue or team                                         | asks first |
| `linear_update_document`      | Change a document's title or content, or move it                                      | asks first |
| `linear_create_milestone`     | Add a milestone to a project                                                          | asks first |
| `linear_update_milestone`     | Change a milestone's name, description or target date                                 | asks first |
| `linear_create_project`       | Create a project, or start one from a template                                        | asks first |
| `linear_update_project`       | Change a project: status, lead, dates, teams, labels, initiatives, description, links | asks first |
| `linear_create_initiative`    | Create an initiative                                                                  | asks first |
| `linear_update_initiative`    | Change an initiative                                                                  | asks first |
| `linear_create_issue_label`   | Create an issue label                                                                 | asks first |
| `linear_update_issue_label`   | Rename or recolor an issue label                                                      | asks first |
| `linear_delete_attachment`    | Remove a link or file from an issue                                                   | asks first |

Good to know:

- Linear has one tool for creating and updating each kind of thing. Roster
  splits it in two, so the prompt says whether something is new or a change,
  and a create can never change an existing issue or document.
- Links between issues are added without touching the existing ones; removing
  one is its own field (`removeBlockedBy` and the like).
- To move an issue into a milestone, `linear_update_issue` with `milestone`.
  Linear has no way to take an issue out of a milestone except moving it to
  another one or out of the project.
- Linear's own MCP server cannot delete an issue, project, document or
  milestone, so neither can Roster or `roster_call`. Do those in Linear. An
  issue you no longer want can be moved to a "Canceled" status, or marked a
  duplicate with `duplicateOf`.
- Linear's tokens last 24 hours and are renewed by Roster when the account is
  used.

## Cloudflare

Nothing to configure. Cloudflare's MCP server lets an app register itself, as
Linear's does.

**Connect:** ask the assistant to connect a Cloudflare account and give it a
name. Open the link and sign in to Cloudflare. Cloudflare then asks two things:

- **How much access:** Minimal, Read only or Full access. With Read only,
  `cloudflare_change` is refused by Cloudflare. Choose Full access to make
  changes; Roster still asks you before each one.
- **Which accounts:** the Cloudflare accounts this login may reach through
  Roster.

| Tool                     | What it does                                                 |            |
| ------------------------ | ------------------------------------------------------------ | ---------- |
| `cloudflare_get`         | One GET request to the Cloudflare API: zones, DNS, Workers…  |            |
| `cloudflare_change`      | One POST, PUT, PATCH or DELETE request to the Cloudflare API | asks first |
| `cloudflare_search_api`  | Find API endpoints in Cloudflare's API description           |            |
| `cloudflare_search_docs` | Search the Cloudflare documentation                          |            |

Both request tools take an API `path`, such as `/zones` or
`/accounts/{account_id}/workers/scripts`, and optional `query` parameters;
`cloudflare_change` also takes a `method` and a JSON `body`. The prompt for a
change shows the method, the path and the body; a long path or body is cut in
the middle, keeping its start and its end.

Good to know:

- **Several Cloudflare logins:** connect each one under its own name, for
  example `main` and `client`. Signing in as a different login needs a browser
  that is not already signed in to Cloudflare as the first one, such as another
  browser profile.
- **One login, several Cloudflare accounts:** pass `account_id` to choose.
  `GET /accounts` lists the ones the login can reach. `{account_id}` in a path
  stands for that account, or for the only one when there is one.
- Cloudflare's own MCP server has one tool, `execute`, that runs a script
  against the whole API. Roster does not offer it, not even through
  `roster_call`: you could not approve a script from the first line of it, and
  every read would need approving. The two request tools build that script for
  one request each.
- Bodies are JSON, so what needs a file upload, such as deploying a Worker, is
  not possible through Roster. Use Wrangler or the dashboard for that.
- Cloudflare's access tokens last an hour and are renewed by Roster when the
  account is used. Each renewal also replaces the refresh token, and Roster
  keeps the new one.

## Craft

Nothing to configure. Craft's MCP server lets an app register itself, as
Linear's does.

**Connect:** ask the assistant to connect a Craft account and give it a name.
Open the link, sign in to Craft and pick the space. One connection is one
space; connect each space under its own name, for example `work` and
`personal`.

| Tool          | What it does                                         |            |
| ------------- | ---------------------------------------------------- | ---------- |
| `craft_read`  | Run one read command: search, list, get blocks…      |            |
| `craft_write` | Run one write command: create a document, add a task | asks first |

Craft's server takes commands rather than many separate tools. Both tools take
one `command`, such as `search --include roadmap`, `documents list` or
`tasks add --markdown "Call Sam"`. `--help`, or `<command> --help`, lists every
command and its flags. The prompt for a write shows the command; a long command
that chains several with `;` is refused, so that none can hide in the part a
long prompt cuts. Send one command per call.

Good to know:

- Craft's own server has two more tools, a rendered preview and undo, which
  serve Craft's own app. Roster does not list them; `roster_call` reaches them,
  always after asking.
- A write that would go over your Craft plan's block limit is refused by Craft,
  and the assistant is shown Craft's reason.
- Craft's access tokens last an hour and are renewed by Roster when the account
  is used. Each renewal also replaces the refresh token, and Roster keeps the
  new one.
- On disconnect, Craft revokes the refresh token but cannot recall the access
  token it already issued, which keeps working until it expires, within the
  hour. Roster says so, with the time.

## Notion

Nothing to configure. Notion's MCP server lets an app register itself, as
Linear's does.

**Connect:** ask the assistant to connect a Notion account and give it a name.
Open the link, sign in to Notion and pick the workspace. One connection is one
workspace; connect each workspace under its own name.

All 56 tools. Each tool's description says what it does; the assistant sees
them all.

| Area                         | Reads                                                                                                                                                                                                              | Changes (ask first)                                                                                                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Pages and folders            | `notion_search`, `notion_fetch`, `notion_list_private_pages`, `notion_list_shared_pages`, `notion_list_favorite_pages`, `notion_list_recent_pages`, `notion_list_page_backlinks`, `notion_get_async_task`          | `notion_create_pages`, `notion_update_page`, `notion_duplicate_page`, `notion_move_pages`, `notion_delete_pages`, `notion_restore_pages`, `notion_update_page_favorites`, `notion_create_folder`, `notion_update_folder` |
| Databases                    | `notion_query_database`, `notion_query_multiple_data_sources`                                                                                                                                                      | `notion_create_database`, `notion_update_data_source`, `notion_delete_databases`, `notion_create_view`, `notion_update_view`                                                                                             |
| Comments and suggested edits | `notion_get_comments`, `notion_get_suggested_edit`                                                                                                                                                                 | `notion_create_comment`, `notion_update_comment`, `notion_delete_comment`, `notion_set_discussion_resolved`, `notion_set_comment_reaction`, `notion_create_suggested_edit`, `notion_resolve_suggested_edit`              |
| Page history                 | `notion_get_version_changes`, `notion_view_version`                                                                                                                                                                | `notion_restore_version`                                                                                                                                                                                                 |
| Files                        | `notion_get_file_download_urls`, `notion_download_attachment`                                                                                                                                                      | `notion_create_attachment`, `notion_create_file_upload`                                                                                                                                                                  |
| People                       | `notion_get_users`, `notion_get_teams`, `notion_get_self`, `notion_get_groups`                                                                                                                                     |                                                                                                                                                                                                                          |
| Meeting notes and calendar   | `notion_query_meeting_notes`, `notion_calendar_list_calendars`, `notion_calendar_list_events`, `notion_calendar_list_coworkers_events`, `notion_calendar_list_calendar_resources`, `notion_calendar_list_contacts` | `notion_create_meeting_note`, `notion_link_meeting_note_to_calendar_event`, `notion_convert_to_meetings_database`, `notion_calendar_create_events`, `notion_calendar_update_events`, `notion_calendar_cancel_events`     |

Good to know:

- Notion's server has 77 tools. Roster leaves out Notion's own AI features:
  its agents and their sessions, its AI skills and memory, the sidebar, and its
  setup guides. `roster_call` reaches them, always after asking.
- Search matches keywords, so short, specific words work best.
- `notion_delete_pages` and `notion_delete_databases` move things to Notion's
  Trash; `notion_restore_pages` brings them back. Notion also wants
  `user_confirmed: true` on a delete, on top of Roster's prompt.
- The calendar tools work on Notion Calendar, and only for calendars connected
  to it. Creating, changing or cancelling an event can notify its attendees.
- Notion's access tokens last eight hours and are renewed by Roster when the
  account is used. Each renewal also replaces the refresh token, and Roster
  keeps the new one.

## ClickUp

Nothing to configure. ClickUp's MCP server lets an app register itself, as
Linear's does.

**Connect:** ask the assistant to connect a ClickUp account and give it a name.
Open the link, sign in to ClickUp and choose the workspaces Roster may use. One
connection is one ClickUp login. To keep two logins apart, a work one and a
personal one, connect each under its own name.

All 66 tools are ClickUp's own, under ClickUp's names. Each tool's description
says what it does; the assistant sees them all.

| Area                                 | Reads                                                                                                                                                                          | Changes (ask first)                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Tasks                                | `clickup_search`, `clickup_filter_tasks`, `clickup_get_task`, `clickup_download_task_attachment`, `clickup_get_task_time_in_status`, `clickup_get_bulk_tasks_time_in_status`   | `clickup_create_task`, `clickup_update_task`, `clickup_delete_task`, `clickup_move_task`, `clickup_add_task_to_list`, `clickup_remove_task_from_list`, `clickup_merge_tasks`, `clickup_add_tag_to_task`, `clickup_remove_tag_from_task`, `clickup_add_task_dependency`, `clickup_remove_task_dependency`, `clickup_add_task_link`, `clickup_remove_task_link`, `clickup_attach_task_file`, `clickup_request_attachment_upload` |
| Comments                             | `clickup_get_task_comments`, `clickup_get_threaded_comments`                                                                                                                   | `clickup_create_comment`, `clickup_update_comment`, `clickup_delete_comment`                                                                                                                                                                                                                                                                                                                                                   |
| Chat                                 | `clickup_get_chat_channels`, `clickup_get_chat_channel_messages`, `clickup_get_chat_message`, `clickup_get_chat_message_replies`                                               | `clickup_send_chat_message`, `clickup_update_chat_message`, `clickup_delete_chat_message`, `clickup_react_to_chat_message`                                                                                                                                                                                                                                                                                                     |
| Docs                                 | `clickup_list_document_pages`, `clickup_get_document_pages`, `clickup_list_document_page_attachments`, `clickup_download_document_page_attachment`                             | `clickup_create_document`, `clickup_create_document_page`, `clickup_update_document_page`                                                                                                                                                                                                                                                                                                                                      |
| Spaces, folders, lists, tags, fields | `clickup_get_workspace_hierarchy`, `clickup_get_list`, `clickup_get_folder`, `clickup_get_list_location`, `clickup_get_custom_fields`                                          | `clickup_create_folder`, `clickup_update_folder`, `clickup_create_list`, `clickup_create_list_in_folder`, `clickup_update_list`, `clickup_create_space_tag`                                                                                                                                                                                                                                                                    |
| Time tracking                        | `clickup_get_current_time_entry`, `clickup_get_time_entries`                                                                                                                   | `clickup_start_time_tracking`, `clickup_stop_time_tracking`, `clickup_add_time_entry`                                                                                                                                                                                                                                                                                                                                          |
| People, reminders, priorities        | `clickup_find_member_by_name`, `clickup_get_user`, `clickup_get_workspace_members`, `clickup_resolve_assignees`, `clickup_search_reminders`, `clickup_get_personal_priorities` | `clickup_create_reminder`, `clickup_update_reminder`, `clickup_update_personal_priorities`                                                                                                                                                                                                                                                                                                                                     |

Good to know:

- ClickUp's server has 75 tools. Roster leaves out its bulk operator and the
  two tools that describe it (one call can change anything, which no prompt can
  show), ClickUp Brain's AI skills, and an old name for
  `clickup_create_comment`. `roster_call` reaches them, always after asking.
- Attachments: `clickup_attach_task_file` takes a public URL or a small file
  as base64; `clickup_request_attachment_upload` gives an upload address for a
  local file of any size. Downloads return a short-lived address, not the
  file.
- If one login covers several workspaces, the assistant names one with
  `workspace_id`, and the approval prompt shows it. A workspace you did not
  choose at sign-in is refused by ClickUp.
- The same ClickUp login cannot be connected twice under two names.
- ClickUp's tokens do not expire, so there is nothing to renew.
- ClickUp offers no way for an app to revoke its own access. Disconnecting
  deletes Roster's copy of the token; to end the access at ClickUp too, remove
  the app in ClickUp's settings.

## Stacklist

Nothing to configure. Stacklist's MCP server lets an app register itself, as
Linear's does.

**Connect:** ask the assistant to connect a Stacklist account and give it a
name. Open the link, sign in to Stacklist and approve. One connection is one
Stacklist login, with every workspace that login belongs to; the assistant
names a workspace by its id. To keep two logins apart, connect each under its
own name.

All 57 tools are Stacklist's own, under Stacklist's names and with its own
argument lists. Each tool's description says what it does; the assistant sees
them all.

| Area                    | Reads                                                                                                                                                                                                                                                                                            | Changes (ask first)                                                                                                                                                                                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stacks and cards        | `stacklist_list_stacks`, `stacklist_get_stack_contents`, `stacklist_search_stacks`, `stacklist_search_cards`, `stacklist_search_semantic_similar`, `stacklist_get_trending_stacks`, `stacklist_get_recent_activity`, `stacklist_get_card_content`, `stacklist_validate_urls`, `stacklist_enrich` | `stacklist_create_stack`, `stacklist_update_stack`, `stacklist_delete_stack`, `stacklist_add_cards`, `stacklist_save_to_stacklist`, `stacklist_save_markdown_batch`, `stacklist_upload_file_card`, `stacklist_update_card`, `stacklist_set_related_cards`, `stacklist_remove_cards`, `stacklist_enrich_card_images` |
| Articles                |                                                                                                                                                                                                                                                                                                  | `stacklist_create_article`, `stacklist_update_article_body`, `stacklist_publish_article`                                                                                                                                                                                                                            |
| Findability and AI help | `stacklist_analyze_content`, `stacklist_check_ai_discoverability`, `stacklist_suggest_improvements`, `stacklist_suggest_card_note`, `stacklist_suggest_hub_bio`, `stacklist_get_stack_analytics`                                                                                                 | `stacklist_auto_tag_cards`, `stacklist_generate_summary`, `stacklist_generate_faq`                                                                                                                                                                                                                                  |
| Profile                 | `stacklist_get_profile`                                                                                                                                                                                                                                                                          | `stacklist_update_profile`, `stacklist_manage_profile_element`, `stacklist_manage_featured_stacks`                                                                                                                                                                                                                  |
| Workspaces and Radar    | `stacklist_list_workspaces`, `stacklist_get_workspace_contents`, `stacklist_get_radar_overview`                                                                                                                                                                                                  | `stacklist_add_stack_to_workspace`                                                                                                                                                                                                                                                                                  |
| Brand personas          | `stacklist_list_persona_brands`, `stacklist_get_persona`, `stacklist_get_persona_job`                                                                                                                                                                                                            | `stacklist_confirm_persona_identity`, `stacklist_generate_persona`, `stacklist_import_persona`, `stacklist_update_persona`                                                                                                                                                                                          |
| Pages                   | `stacklist_describe_surfaces`, `stacklist_list_surfaces`, `stacklist_get_surface`                                                                                                                                                                                                                | `stacklist_create_surface`, `stacklist_update_surface_blocks`, `stacklist_publish_surface`, `stacklist_connect_podcast_feed`                                                                                                                                                                                        |
| Help and jobs           | `stacklist_get_help`, `stacklist_get_job`                                                                                                                                                                                                                                                        |                                                                                                                                                                                                                                                                                                                     |

Good to know:

- Stacklist's server has 59 tools. Roster leaves out `list_collections` and
  `update_collection`, which Stacklist has retired: they change nothing and
  only point to the page tools. `roster_call` reaches them, always after
  asking.
- Some reads use your Stacklist plan and limits without changing anything,
  so they run without asking, also on a read-only account:
  `stacklist_search_semantic_similar` uses search credits, as its description
  says, and the AI reads (`stacklist_check_ai_discoverability` and the three
  `stacklist_suggest_` tools) count toward your Stacklist usage limits.
  `stacklist_enrich` and `stacklist_validate_urls` have Stacklist fetch the web
  addresses the assistant gives them. Roster follows Stacklist's own label for
  each tool here, as it does for every app.
- Among the changes, the summary and FAQ tools use AI credits, and generating
  a persona uses that brand's one generation a week.
- Some changes take Stacklist's own second step, where the first call changes
  nothing and has the assistant check with you:
  - `stacklist_delete_stack` and `stacklist_remove_cards` need
    `confirmed: true`;
  - `stacklist_update_stack` needs `confirmRemoveCards` when it would drop
    cards;
  - `stacklist_manage_featured_stacks` needs `confirmed` before featuring a
    private stack, which makes it public;
  - the persona tools hand back a `confirmToken` for the second call.

  On an account set to ask, Roster asks before both calls. On a trusted
  account it asks before neither, and Stacklist's own step is the only check.
  If you approve on Roster's approval page (with a passkey, or from an app that
  cannot show Roster's prompt), the first call's answer, with any
  `confirmToken`, shows on that page and not to the assistant: give the token
  to the assistant yourself.

- Persona tools take `organizationId: null` for your personal account.
- The same Stacklist login cannot be connected twice under two names.
- Stacklist's access tokens last an hour and are renewed by Roster when the
  account is used. Each renewal also replaces the refresh token, and Roster
  keeps the new one.
- Stacklist offers no way for an app to revoke its own access, and Roster found
  no page in Stacklist for removing one. Disconnecting deletes Roster's copy of
  the tokens, which was the only copy, and the last access token stops working
  within the hour. The refresh token is not cancelled at Stacklist itself.

## Gmail

Read and draft only. Roster can search and read mail, read text attachments,
and create, change and delete drafts. It cannot send, and cannot delete,
archive or label mail.

Roster uses Google's regular Gmail API. All it needs is a Google Cloud project
of your own with that API switched on. The scopes Roster asks for are
"restricted" in Google's terms, which decides how your OAuth app can be set up:

- **Internal** (everyone who connects is in your Google Workspace): no review,
  and connections last until revoked. The simplest choice for a team.
- **External, in "Testing"** (for example personal `gmail.com` accounts): works
  for up to 100 test users you list, without review. Google expires refresh
  tokens after seven days while the app is in "Testing", so these accounts need
  reconnecting weekly.
- **External, published**: needs Google's verification and a security
  assessment, because of the restricted scopes.

### 1. Set up the Google Cloud project

In the [Google Cloud console](https://console.cloud.google.com), in a project
of your own:

1. Enable the **Gmail API** (`gmail.googleapis.com`).
2. Configure the OAuth consent screen. Choose **Internal** if everyone who will
   connect is in your Google Workspace; otherwise **External**, and add each
   person's address as a test user. Add these scopes:
   - `openid`
   - `https://www.googleapis.com/auth/userinfo.email`
   - `https://www.googleapis.com/auth/gmail.readonly`
   - `https://www.googleapis.com/auth/gmail.compose`
3. Create credentials → **OAuth client ID** → type **Web application**, with
   this authorised redirect URI:

   ```
   https://roster.example.com/connect/gmail/callback
   ```

   (`http://127.0.0.1:8080/connect/gmail/callback` for a local install.)

### 2. Give Roster the client's credentials

```sh
ROSTER_OAUTH_GMAIL_CLIENT_ID=….apps.googleusercontent.com
ROSTER_OAUTH_GMAIL_CLIENT_SECRET=…
```

Then `docker compose up -d`. Set both values or neither.

### 3. Connect

Ask the assistant to connect a Gmail account and give it a name. Google always
shows the account chooser and the consent screen; that is deliberate, so that
adding a second mailbox does not silently reuse the first.

| Tool                   | What it does                           |            |
| ---------------------- | -------------------------------------- | ---------- |
| `gmail_search_threads` | Search mail with Gmail's search syntax |            |
| `gmail_get_thread`     | Read a thread and its messages         |            |
| `gmail_get_message`    | Read one message                       |            |
| `gmail_list_labels`    | List the account's labels              |            |
| `gmail_list_drafts`    | List drafts                            |            |
| `gmail_create_draft`   | Save a draft. Never sends              | asks first |
| `gmail_update_draft`   | Replace a draft's content. Never sends | asks first |
| `gmail_delete_draft`   | Delete a draft                         | asks first |
| `gmail_get_attachment` | Read a text attachment                 |            |

Good to know:

- `gmail_get_attachment` returns text attachments only (plain text, CSV, JSON,
  calendar invites and the like), up to 2 MB. A tool's answer reaches the
  assistant as text, so a PDF or an image would arrive as an unreadable blob;
  open those in Gmail.
- `gmail_update_draft` replaces the whole draft. A reply stays a reply, in its
  thread.

- Roster asks Google for two Gmail permissions: read mail, and compose. Google
  has no draft-only permission, and "compose" technically includes sending.
  Roster offers no tool that sends, and `roster_call` (below) cannot do so
  without your approval.
- Roster asks for nothing that could trash, archive or relabel mail, so even
  `roster_call` cannot do those things.

## Calling a tool Roster does not list

`roster_call` forwards a call to any tool of the provider's MCP server by name
(for Gmail, any of its nine tools):

```
roster_call(provider: "linear", account: "work", tool: "list_cycles", args: {…})
```

It exists so that you are not blocked by a tool Roster has not added yet.
Roster cannot know whether an unlisted tool reads or writes, so **`roster_call`
always asks first**, even for something that only reads.

The one exception is a tool that a connector replaces with narrower ones
because it cannot be approved safely as it is, such as Cloudflare's `execute`.
`roster_call` refuses it and names the tools to use instead.

## When an account stops working

`roster_list_accounts` shows a status for every account:

| Status          | Meaning                                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `active`        | Working.                                                                                                                         |
| `needs_reauth`  | The provider rejected the stored token: access was revoked, or it was unused for too long. Connect it again under the same name. |
| `verify_needed` | A renewal timed out and Roster cannot tell whether it went through. It checks again on the next use.                             |
| `revoked`       | Access was withdrawn at the provider. Connect it again.                                                                          |

When the assistant uses an account in one of these states, Roster's answer tells
it to reconnect the account under the same name and give you the link, so it can
ask you mid-task. Reconnecting under the same name keeps the name working. It has to be the same
provider account as before; Roster refuses to quietly point an existing name at
a different account.

Roster renews a token when the account is used. It does not yet renew on a
schedule, so an account left unused for longer than the provider keeps its
refresh token valid has to be connected again.

## Disconnecting

Ask the assistant to disconnect an account by name. After you approve, Roster
revokes its access at the provider where the provider supports that, deletes
its copy of the tokens, and frees the name.

## Adding a connector

A connector is one file that describes the provider's MCP server, the tools to
offer and which of them write. See
[CONTRIBUTING.md](../CONTRIBUTING.md#adding-or-changing-a-connector), and
`packages/connectors/linear` for the simplest example.

### Planned: Atlassian

Not built. This is what is known, checked in November 2026 without an account:

- Atlassian runs an official remote MCP server: `https://mcp.atlassian.com/v1/mcp`.
- It passes Roster's discovery and accepts self-registration with PKCE, the way
  Linear does. A connector should need no app of your own and no settings.
- It refuses to list its tools without a signed-in account.

What is missing is everything that has to be read from a live account: the tool
list, which of the tools write, the tool that identifies the account, and the
shape of the provider's tokens, so that redaction can catch them. If you have
an account and want this, that is the contribution.
`scripts/introspect-upstream.mjs` prints the tool list to start from.

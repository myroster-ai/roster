# Changelog

Everything a person running Roster would notice, newest first.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Before 1.0, a minor version (0.2.0) may contain breaking changes; they are
always listed under "Changed" or "Removed" with what to do about them.

## [Unreleased]

## [0.9.0] - 2026-12-08

### Added

- A Stacklist connector, with nothing to set up: Stacklist's MCP server lets
  Roster register itself. One connection is one Stacklist login, with its
  workspaces. It offers 57 of Stacklist's 59 tools, under their own names and
  with their own argument lists: stacks, cards, articles, profiles,
  workspaces, pages, personas and the findability tools. Stacklist's two
  retired collection tools are left out. Reads are held to Stacklist's own
  read-only labels, like the other connectors. Stacklist cannot revoke a
  token, so disconnecting deletes Roster's copy and the last access token
  expires within the hour. See docs/connectors.md.

### Changed

- **Roster refuses to start when the database does not enforce row-level
  security**, for example when `DATABASE_URL` is a superuser or the tables'
  owner. It used to log a warning and carry on, with each person's data kept
  apart only by Roster's own queries. The bundled Docker Compose and the
  Railway setup in docs/deployment.md already connect as `roster_app` and are
  not affected. If yours does not, point `DATABASE_URL` at `roster_app` and
  `ROSTER_REFRESHER_DATABASE_URL` at `roster_refresher`, or set
  `ROSTER_ALLOW_UNENFORCED_RLS=1` to start anyway (docs/configuration.md,
  "Database roles").

### Fixed

- A change no longer refuses `null` or a blank value for a required argument
  whose own schema accepts it. Stacklist's persona tools take
  `organizationId: null` for the personal account, and every such call was
  refused before anyone was asked. Plain text arguments such as ids are still
  refused when blank.
- Craft's refresh-token pattern no longer slows down on long runs of spaces.
  Patterns run on every tool result, and about 100 KB of spaces in one held
  the gateway for some 6 seconds.

### Security

- Every connector tool now states whether it changes anything. Before, a tool
  that left it out was treated as a read: no approval, and allowed on
  read-only accounts, so a tool added or renamed without a decision would
  have written without asking. It is now a build error, Roster refuses such a
  connector when it starts, and anything not stated as a read asks first.
- The providers' own read-only labels are recorded with their tool lists for
  Linear, Notion, ClickUp, Craft and Cloudflare, and a test fails if Roster
  treats as a read any tool the provider does not label read-only. Every
  current read matches, except three Cloudflare reads named in the connector
  with their reasons: `cloudflare_get` (Roster builds it to send one GET), and
  the API-spec and docs searches, which cannot reach an account. Gmail's reads,
  which are Roster's own code, are tested to send only GET, and a bundled
  connector without one of these checks fails the build.
- Provider discovery refuses private and metadata addresses however they are
  written. Before, `https://[::ffff:169.254.169.254]/`, NAT64 addresses,
  6to4 and Teredo addresses, `100.64.0.0/10`, `[::]` and `localhost.` passed
  the check, so a provider's
  compromised metadata could point a token request at them. Addresses are now
  parsed and compared with address ranges, not matched as text.
- Everything an app's MCP server sends during one call is limited to 10 MB,
  and a stream it closes is not reopened. Before, one endless answer could take
  the memory of the single gateway process that serves everybody. Past the
  limit Roster stops reading and tells the assistant to ask for less, or, if it
  was a change, to check whether it was made before asking again. A file larger than about 7 MB, which the app sends as text, no
  longer comes through. Each request already had the MCP library's 60-second
  timeout; now the whole call also ends after two minutes, including the step
  of the handshake that had no timeout. Gmail, which Roster calls through
  Google's API, already had its own limits.
- A server error on `/mcp` answers `server_error`, as every other route does.
  It used to return the error's own text, redacted, which could name internal
  hosts.
- Every response carries `X-Content-Type-Options: nosniff`, and outside dev
  mode `Strict-Transport-Security`.
- A refused token is logged at most once a minute per reason, with a count of
  the rest, so nobody can fill the log by sending bad tokens.
- A rejected promise that nothing handled is logged instead of ending the
  process, which would lose every pending approval.

## [0.8.0] - 2026-12-07

### Added

- Passkeys that approve changes. A person who registers one approves every
  change on the approval page with it: writes, `roster_call`, and changing the
  mode of, renaming or disconnecting an account. Their API token, a remembered
  browser and the assistant's prompt no longer approve anything for them, so
  an assistant that can read the token cannot approve its own changes. Opt-in
  per person, with sign-in on; nothing changes for anyone without a passkey.
  See "Approving with a passkey" in docs/how-it-works.md.
- `roster passkey <name>` prints a one-time link that registers a passkey for
  that person. `--reset` prints one that replaces their passkeys with a new
  one in a single step (for a lost passkey), and `--off` one that removes them
  and turns passkey approval off. Only the operator can make these: they are
  signed with `ROSTER_SIGN_IN_KEY`, not opened with the person's token. See
  "Passkeys" in docs/deployment.md.

### Security

- An assistant that can read a person's API token can no longer approve that
  person's changes, once the person has registered a passkey: not on the
  approval page, and not by answering the prompt from a client of its own.
- A failure while serving the approval page now answers with an error page
  instead of stopping the process.
- The approval page no longer reads a post without a decision as an approval:
  anything but Approve or Decline is refused, and nothing is changed.
- A change waiting on the approval page is dropped after five attempts to
  decide it that fail: a wrong token, or a passkey answer that does not
  confirm it.

### Upgrading

- Migration `0003_approver_passkeys.sql` adds the `approver_passkeys` table,
  with the same per-person row-level security as connected accounts.
  `roster migrate` applies it on start. An older image ignores the table, so
  going back turns passkey approval off for everyone.

## [0.7.1] - 2026-12-04

### Security

- Connecting an account is now tied to the browser that started it. Pressing
  Continue gives that browser a cookie for the one connection, and the
  provider's callback connects straight away only when it comes back with it.
  Any other browser gets a page that names whose Roster the account joins and
  connects only when the person presses Connect. Before, a provider's consent
  page forwarded to someone else would have stored their account under the
  sender's name.
- `SECURITY.md` and the Claude Code guide now say plainly that an API token
  approves writes too: an assistant that can read the token can approve its own
  changes. Approving with a passkey is planned.
- The approval prompt and the approval page remove invisible characters from
  what they show (a right-to-left override could make an address read
  backwards). The prompt also says how much of a long value is cut
  (`…[412 not shown]…`) and caps a tool name, which `roster_call` takes from
  the model. An `account` argument that `roster_call` passes on to the provider
  is now shown in both.
- After a write is approved, Roster reads the account again and does not write
  if it was made read-only meanwhile, or if its name now belongs to another
  account. Changing an account's mode, renaming and disconnecting check the
  same, so a disconnect approved for one account cannot remove another that
  took its name. This holds for approvals on the approval page too.
- Roster's own tools now count against the per-person rate limit, and changing
  an account's mode, renaming and disconnecting have a tighter budget of their
  own. Unfinished connections and connect links are capped per person.

## [0.7.0] - 2026-12-04

### Added

- ClickUp: 66 tools, up from 13. Everything ClickUp's server offers except
  its bulk operator (one call can change anything, which no prompt can show),
  ClickUp Brain's AI skills and an old alias: deleting, moving and merging
  tasks, tags, dependencies and links, attachments, editing and deleting
  comments, chat, docs, folders and lists, custom fields, time tracking,
  reminders and Personal Priorities.
- Notion: 56 tools, up from 9. Everything Notion's server offers except its
  own AI features (agents, AI skills, memory, the sidebar): listing private,
  shared, favorite and recent pages, moving, duplicating, trashing and
  restoring pages and databases, creating and changing databases and views,
  editing and resolving comments, suggested edits, page history and
  restoring a past version, files, meeting notes and Notion Calendar.
- Gmail: changing and deleting drafts, and reading text attachments
  (`gmail_update_draft`, `gmail_delete_draft`, `gmail_get_attachment`). Roster
  still cannot send, and cannot delete or change received mail.
- Linear: 14 more tools, 40 in all. Initiatives (list, read, create, change),
  project labels, templates (and starting an issue or project from one),
  reading an issue's attachments and removing one, editing and deleting
  comments, changing and deleting project updates, and renaming issue labels.
  Comments can go on projects, initiatives, documents, milestones and updates,
  and reply in a thread.
- `linear_list_issues` filters by project, cycle, label, parent, creator,
  priority and words, pages through results, and can return each issue's
  milestone. `linear_list_projects` filters by initiative, status, label and
  member.
- `linear_update_issue` says it moves an issue into a milestone, and can mark
  a duplicate and attach links. `linear_update_document` can move a document.

### Changed

- The confirmation prompt waits 4 minutes for an answer instead of 60 seconds,
  so a person working in another session can come back to it. A proxy of your
  own in front of Roster has to keep a silent response open that long.
- The prompt's last line says how to stop being asked for that account ("Tired of these? Tell your assistant: trust linear work"), and a prompt nobody answered tells the
  assistant it can offer that. Neither appears for `roster_call` or the account
  tools, which ask on a trusted account too.
- A trusted account now also runs its connector's listed deletes without
  asking: on Linear, deleting a comment or a project update and removing an
  attachment; on ClickUp, deleting a task, comment or chat message; on Notion,
  moving pages and databases to Trash; on Gmail, deleting a draft. The prompt
  that turns trust on now says "changes AND DELETES". To keep deletes asking,
  set the account back to `ask`.

### Fixed

- The Linear docs said `roster_call` reaches deletes of issues and documents.
  Linear's own server has no delete for issues, projects, documents or
  milestones; the docs now say to do those in Linear.

## [0.6.0] - 2026-12-04

### Added

- A third write mode, `trusted`, for an account an agent works in: approve it
  once with `roster_set_account_mode`, and that account's own write tools run
  without a prompt until it is set back to `ask`. `roster_call`, and renaming,
  disconnecting or changing the mode of an account, still ask. The prompt that
  turns it on says it means no more prompts. See "Trusted accounts" in
  docs/how-it-works.md.
- Linear: milestones (list, read, create, change), projects (read, create,
  change status, lead, dates, teams and links), cycles, issue labels (list,
  create), people, and comments on issues, projects, documents and milestones.
  `linear_create_issue` can now place a new issue in a project, milestone,
  cycle and status, assign and label it, and link it to the issues it blocks or
  is blocked by, in one call; `linear_update_issue` can set its milestone.
  Every change asks first, unless the account is trusted.

### Changed

- The prompt for `roster_set_account_mode` says what the new mode does, for
  example "set the WRITE MODE to READ-ONLY", instead of only "change the write
  mode".

### Upgrading

- Migration `0002_account_write_mode_trusted.sql` widens the write-mode check to
  allow `trusted`. `roster migrate` applies it on start; existing accounts keep
  their mode. Before going back to an older image, set trusted accounts to
  `ask`: the older image does not know the mode.

## [0.5.1] - 2026-12-04

### Changed

- An account that needs connecting again now says so in words, and tells the
  assistant how: call `roster_connect_account` with the same provider and name,
  and give the user the link. Before, it gave only the status, such as
  `needs_reauth`. A renewal that did not go through says to try again first. On
  an approval page, a change whose account stopped working meanwhile tells the
  person to ask their assistant to reconnect it.

## [0.5.0] - 2026-12-04

### Added

- Linear: move an issue to another status and change its fields, add or remove
  "blocked by", "blocks" and "related" links (`linear_update_issue`), post a
  project update (`linear_create_status_update`), and create, read and edit
  documents. Reading a team's statuses, documents and project updates needs no
  approval; every change asks first. Creating and updating are separate tools,
  so a create can never change something that exists.

### Changed

- A write that leaves out an argument its tool requires is refused before
  anyone is asked, with the name of what is missing. Before, it reached the
  provider, which for an update without an id could have meant a create.

## [0.4.0] - 2026-12-03

### Added

- ClickUp connector, on ClickUp's official MCP server. Nothing to configure:
  Roster registers itself. Search and read tasks, lists and docs; create and
  update tasks and comment, each after asking. One connection is one ClickUp
  login, covering the workspaces chosen at sign-in. ClickUp offers no way to
  revoke access from an app, so disconnecting deletes Roster's copy of the
  token and the app is removed in ClickUp's settings.

### Changed

- Gmail: a message or thread id that is not in the account's mailbox now says
  so, and tells the assistant to use the account whose search returned it,
  instead of passing on Gmail's "Requested entity was not found". A reply to
  such a message says nothing was drafted. The usual cause is an id found in
  one account and used with another.

## [0.3.1] - 2026-12-02

### Added

- Every tool carries MCP tool annotations (`readOnlyHint`, `destructiveHint`,
  `idempotentHint`, `openWorldHint`), so clients and directories can show which
  tools only read and which can delete. They are hints: what Roster asks you
  about, and what a read-only account refuses, is unchanged.

## [0.3.0] - 2026-12-01

### Added

- `roster stdio` lists every tool over standard input and output, including
  Gmail, with no database and no secrets. A tool call is refused. It is how a
  directory inspects Roster, not how an assistant connects. The gateway is
  still `roster serve`.
- Each connected account has a write mode. `read-only` refuses every write to
  that account before anyone is asked, so an assistant that picks the wrong
  account changes nothing. Reading still works. `ask`, the default, asks before
  each write as before. Set it with `roster_set_account_mode`, which asks you
  first in both directions. Existing accounts start at `ask`.

### Changed

- The database gains a `write_mode` column on `connected_accounts`
  (`0001_account_write_mode.sql`). `migrate` adds it, as it does on every
  upgrade; nothing else to do. A read-only Gmail account cannot save drafts,
  since a draft is a write. Going back to 0.2.1 afterwards ignores the column,
  so every account asks before writes again, read-only ones included.

## [0.2.1] - 2026-12-01

### Added

- The container image carries the label the official MCP Registry checks
  (`io.modelcontextprotocol.server.name`). Nothing about how Roster runs changes.

## [0.2.0] - 2026-12-01

Upgrading: if you connected Slack accounts, see Removed.

### Added

- A Craft connector. One connection is one Craft space, so several spaces each
  get their own name. `craft_read` and `craft_write` each take one Craft
  command, such as `search --include roadmap` or `tasks add --markdown "…"`;
  a long command that chains several with `;` is refused, so the prompt can show
  every command it approves. No setup.
- A Notion connector. One connection is one Notion workspace. Search, read and
  query databases; create and edit pages and comment, each after asking. No
  setup.

### Removed

- The Slack connector. Slack lets only internal apps, or apps listed in its
  Marketplace, use its MCP server, so one Roster could hold Slack accounts from
  one workspace only. Holding several accounts per app is what Roster is for, so
  Slack's own MCP server serves you just as well.
  - Slack accounts you connected stay in `roster_list_accounts`, with their
    tokens stored, until you disconnect them. Disconnecting one works, but
    Roster can no longer revoke its access: remove the app in Slack yourself.
  - Remove `ROSTER_OAUTH_SLACK_CLIENT_ID` and `ROSTER_OAUTH_SLACK_CLIENT_SECRET`
    from your settings. Roster ignores them, and you can delete the Slack app.

### Fixed

- A token of the form `uuid:…:…` (Linear, Cloudflare, Notion) after `Bearer `
  in a log line was masked only up to its first colon, leaving the secret parts
  readable. The whole token is masked now.
- Connecting an app whose sign-in page hands on to a second address (Craft and
  Notion both do) did nothing on the first click of Continue, and the second
  click said the link had expired. The confirm page now lets the browser follow
  those hops.
- Disconnecting an account whose provider revokes the refresh token but cannot
  recall a short-lived access token (Craft) now says when that access token
  expires, instead of warning that it still works and should be revoked by hand.

### Security

- `cross-spawn`, which Roster gets through the MCP SDK, is pinned to 7.1.2 for
  GHSA-ghv9-86vm-4v8m (command injection on Windows when running a batch file).
  Roster never reaches that code, and its image is Linux; the pin clears the
  alert that image scanners raise.

## [0.1.0] - 2026-11-30

The first public release.

### Added

- The Roster gateway: one MCP server that holds several accounts per app and
  lets you choose between them by name.
- Connectors for Linear, Cloudflare, Slack and Gmail. Gmail uses Google's regular
  Gmail API, so it works in any Google Cloud project, with no preview enrolment.
  Cloudflare offers the whole API as one read tool and one change tool, so
  reads need no approval and a change is approved by its method and path.
- Sign-in with named API tokens, one per person. Each name owns its own
  connected accounts. Normally only hashes of the tokens are kept in the
  configuration.
- `ROSTER_TOKEN`: one API token in plain form, for hosts that deploy from a
  form and cannot run the `token` command first, such as Railway. It signs in
  under `ROSTER_TOKEN_NAME` (default `me`) and can sit next to `ROSTER_TOKENS`.
- Sign-in from the Claude desktop and web apps and from ChatGPT, for a Roster on
  a public https address. Off unless `ROSTER_SIGN_IN_KEY` is set. A person signs in by
  pasting their API token into a page on their own Roster. Desktop apps that
  sign in through the browser, such as Codex, can use the same page; the code
  is sent back to the person's own computer.
- Renaming a connected account (`roster_rename_account`), for example from
  `work` to `acme`. Only the name changes: the account stays connected,
  with nothing to approve at the provider again.
- Approval links for clients that cannot show the confirmation prompt, such as
  ChatGPT. With sign-in on, a change comes back as a one-time link to a page on
  your Roster; it is made when you approve it there with your token, and a
  browser can be remembered for 30 days.
- A confirmation step, shown to the person and not the model, before any call
  that changes something. A tool that changes something takes only the
  arguments it declares, so everything that is sent is something it explains.
- Connect links open a page naming whose Roster the account joins before the
  provider is opened, and a link preview in a chat app does not use them up.
- Stored provider tokens are encrypted with a master key held outside the
  database: `ROSTER_MASTER_KEY`, or optionally a Google Cloud KMS key. Each
  is bound to its own account and owner, so one copied to another row does
  not decrypt.
- Per-owner row-level security in Postgres, with separate least-privilege
  database roles for the gateway and for token refresh.
- Per-owner and per-account rate limits.
- A single `roster` command: `serve`, `migrate`, `token`, `version`.
- A container image for amd64 and arm64 at `ghcr.io/myroster-ai/roster`, signed,
  with an SBOM and build provenance, and a Docker Compose file that runs Roster
  with its own Postgres.
- Running Roster on Railway, in the deployment guide.

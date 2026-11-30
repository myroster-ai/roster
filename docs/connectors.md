# Connectors

A connector lets Roster hold accounts for one app and forward the assistant's
calls to that app's own MCP server (for Gmail, to Google's Gmail API). Roster adds the account name, the stored
token, the approval step for writes, and nothing else: what comes back is the
provider's answer, passed through and never stored.

| App                       | Setup before first use                 | Accounts per install                  |
| ------------------------- | -------------------------------------- | ------------------------------------- |
| [Linear](#linear)         | None                                   | Any number, from any workspace        |
| [Cloudflare](#cloudflare) | None                                   | Any number, from any login            |
| [Slack](#slack)           | Create a Slack app in your workspace   | Any number, all in that one workspace |
| [Gmail](#gmail)           | Create an OAuth client in Google Cloud | Any number (see the limits)           |

Tools marked **asks first** change something, so Roster shows you a prompt
naming the account and waits for your approval.

Every address below uses `https://roster.example.com` for the address of your
Roster. For a local install that is `http://127.0.0.1:8080`.

## Linear

Nothing to configure. Linear lets an app register itself, so Roster does that
the first time someone connects an account.

**Connect:** ask the assistant to connect a Linear account and give it a name.
Open the link, pick the workspace on Linear's page, approve.

| Tool                    | What it does                                       |            |
| ----------------------- | -------------------------------------------------- | ---------- |
| `linear_list_issues`    | List issues, filtered by team, assignee or state   |            |
| `linear_get_issue`      | Get one issue by its identifier, such as `ENG-123` |            |
| `linear_list_teams`     | List the teams the account can see                 |            |
| `linear_list_projects`  | List projects, optionally for one team             |            |
| `linear_create_issue`   | Create an issue in a team                          | asks first |
| `linear_create_comment` | Comment on an issue                                | asks first |

Good to know:

- Roster creates issues and comments; it does not edit or delete existing ones.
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

## Slack

Slack only lets two kinds of app use its MCP server: apps listed in the Slack
Marketplace, and **internal apps**, which work only in the workspace that
created them. So each Roster install uses a Slack app that you create in your
own workspace. That takes about five minutes and needs permission to create
apps there.

The consequence: **one Roster install connects Slack accounts from one
workspace.** Several people in that workspace can each connect their own
account. A second workspace needs a second Roster install.

Slack requires an `https` address for the redirect, so Roster must be reachable
over HTTPS first. See [Deployment](deployment.md).

### 1. Create the app

Go to [api.slack.com/apps](https://api.slack.com/apps) → **Create New App** →
**From a manifest** → choose your workspace → paste this, with your own address
in `redirect_urls`:

```yaml
display_information:
  name: Roster
  description: Lets my AI assistant use my Slack account, with my approval.
oauth_config:
  redirect_urls:
    - https://roster.example.com/connect/slack/callback
  scopes:
    # User scopes: Roster acts as the person who connects, never as a bot.
    user:
      - search:read.public
      - search:read.private
      - search:read.im
      - search:read.mpim
      - search:read.users
      - search:read.files
      - channels:history
      - groups:history
      - im:history
      - mpim:history
      - channels:read
      - groups:read
      - im:read
      - mpim:read
      - users:read
      - users:read.email
      - chat:write
settings:
  org_deploy_enabled: false
  socket_mode_enabled: false
  # Cannot be switched off again. Access tokens then last 12 hours and Roster
  # renews them.
  token_rotation_enabled: true
```

Three things to get right:

- **Do not activate public distribution.** That would make the app "unlisted",
  and Slack refuses those on its MCP server.
- **Leave token rotation on.** A stolen access token then stops working within
  twelve hours.
- **Keep the scope list as it is.** Roster checks that every scope was granted
  and refuses the connection otherwise.

Roster always uses PKCE. If the app's **OAuth & Permissions** page offers to opt
in to PKCE, do so; ours is set up that way.

### 2. Turn on MCP access for the app

In the app's settings, open
`https://api.slack.com/apps/<your app id>/app-assistant` (**Agents & AI Apps**
in the sidebar, at the time of writing) and enable MCP server access for the
app.

This step is easy to miss, and the symptom is confusing: connecting works, and
then every call fails with `App is not enabled for Slack MCP server access`.

### 3. Give Roster the app's credentials

From the app's **Basic Information** page, copy the **Client ID** and **Client
Secret** into `.env`:

```sh
ROSTER_OAUTH_SLACK_CLIENT_ID=…
ROSTER_OAUTH_SLACK_CLIENT_SECRET=…
```

Then `docker compose up -d`. The log shows
`Static OAuth clients configured: slack.` Set both values or neither: with only
one, Roster refuses to start and names the missing one.

### 4. Connect

Ask the assistant to connect a Slack account and give it a name.

| Tool                              | What it does                                         |            |
| --------------------------------- | ---------------------------------------------------- | ---------- |
| `slack_search_public`             | Search messages and files in public channels         |            |
| `slack_search_public_and_private` | Search everything the account can see, including DMs |            |
| `slack_search_channels`           | Find channels by name or description                 |            |
| `slack_search_users`              | Find people by name, email or profile                |            |
| `slack_read_channel`              | Read messages from a channel, group or DM            |            |
| `slack_read_thread`               | Read a thread and its replies                        |            |
| `slack_read_user_profile`         | Read a person's profile                              |            |
| `slack_list_channel_members`      | List the members of a channel                        |            |
| `slack_send_message_draft`        | Save a draft in Slack. Nothing is sent               | asks first |
| `slack_send_message`              | Send a message as you                                | asks first |

Good to know:

- Roster acts as the person who connected, with what they can see in Slack.
- Scheduling a message for later is deliberately not offered: you would approve
  now and the effect would arrive when nobody is watching.
- If connecting fails on Slack's page with
  `invalid_team_for_non_distributed_app`, you are signing in to a different
  workspace from the one the app belongs to.

## Gmail

Read and draft only. Roster can search and read mail and create drafts. It
cannot send, delete, archive or label anything.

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

Good to know:

- Roster asks Google for two Gmail permissions: read mail, and compose. Google
  has no draft-only permission, and "compose" technically includes sending.
  Roster offers no tool that sends, and `roster_call` (below) cannot do so
  without your approval.
- Roster asks for nothing that could trash, archive or relabel mail, so even
  `roster_call` cannot do those things.

## Calling a tool Roster does not list

`roster_call` forwards a call to any tool of the provider's MCP server by name
(for Gmail, any of its six tools):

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

Reconnecting under the same name keeps the name working. It has to be the same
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

### Planned: Notion and Atlassian

Neither is built. This is what is known, checked in November 2026 without an
account on either:

- Both providers run an official remote MCP server: `https://mcp.notion.com/mcp`
  and `https://mcp.atlassian.com/v1/mcp`.
- Both pass Roster's discovery and accept self-registration with PKCE, the way
  Linear does. A connector for either should need no app of your own and no
  settings.
- Both refuse to list their tools without a signed-in account.

What is missing is everything that has to be read from a live account: the tool
list, which of the tools write, the tool that identifies the account, and the
shape of the provider's tokens, so that redaction can catch them. If you have
an account and want one of these, that is the contribution.
`scripts/introspect-upstream.mjs` prints the tool list to start from.

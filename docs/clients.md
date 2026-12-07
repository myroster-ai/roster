# Connecting your assistant

Roster is an MCP server. Anything that can talk to a remote MCP server can use
it, as long as it can do three things:

1. **Connect over Streamable HTTP** to `<your Roster address>/mcp`.
2. **Say who you are.** Most clients send a header with every request:
   `Authorization: Bearer <your token>`. The Claude desktop and web apps,
   ChatGPT and some desktop apps sign in through a page instead; see
   [below](#claude-desktop-and-web-apps).
3. **Show elicitation prompts.** This is how Roster asks you to approve a write.
   A client without it can still read; every write is refused, never performed
   silently.

Your token is the one `roster token <name>` printed, starting with `rst_`. It
is a password: it lets its holder use your connected accounts through Roster.
Keep it out of files you commit or share.

An assistant connects over HTTP, as above. `roster stdio` is a different thing:
it only lists the tools, so a directory can inspect them, and it refuses every
call. See [Inspecting the tools](how-it-works.md#inspecting-the-tools).

The examples use `http://127.0.0.1:8080`, the address of a local install. If
your Roster is behind HTTPS, use that address instead, for example
`https://roster.example.com/mcp`.

## Claude Code

```sh
claude mcp add --transport http roster http://127.0.0.1:8080/mcp \
  --header "Authorization: Bearer rst_your_token_here"
```

Add `--scope user` to make it available in every project rather than only the
current one. Run `/mcp` inside Claude Code to check that `roster` is connected.

The token is saved in Claude Code's configuration, where an agent with a shell
can read it, and without a passkey a token approves writes too. To stop that,
register a passkey (see [Approving with a passkey](how-it-works.md#approving-with-a-passkey)):
Claude Code then gives you a link to Roster's approval page for every change,
instead of the prompt. See "An API token is a password" in
[SECURITY.md](../SECURITY.md).

Roster is developed and tested with Claude Code, which shows the approval
prompt for writes. When Claude Code runs without a person in front of it
(headless or in CI), it cannot show the prompt, so writes are refused there.

In that prompt **Accept** is already selected, so pressing Enter approves the
write. To refuse, press the Right arrow and then Enter, or press Esc. Read the
account and the tool before you press anything.

See the [Claude Code MCP documentation](https://code.claude.com/docs/en/mcp).

## Claude desktop and web apps

These apps connect from Anthropic's servers, not from your computer, and they
cannot send a fixed header. They sign you in through a page on your Roster. Two
things have to be true first, and both are up to whoever runs it:

- Roster has a public `https` address. A Roster that listens only on your own
  machine cannot be reached by these apps; use Claude Code or Cursor with it.
- Sign-in is switched on. See
  [Deployment](deployment.md#sign-in-from-the-claude-apps-and-chatgpt).

Then, in Claude, add a custom connector with the address of your Roster, for
example `https://roster.example.com/mcp`, and connect it. Claude opens Roster's
sign-in page. Check that the page is on your Roster's own address, paste your
token and select **Sign in**. You are sent back to Claude, signed in.

Good to know:

- **You are the same person everywhere.** The accounts you connected from Claude
  Code are there in the Claude apps, and the other way round.
- **The sign-in lasts 90 days.** After that Claude asks you to connect again.
  It ends sooner if your token is replaced.
- **Open the sign-in page only from Claude,** and only when you have just asked
  Claude to connect. Do not paste your token into a page somebody sent you a
  link to, even when it is on your own Roster.
- **Approving writes.** Before each write, Claude shows "Roster requests your
  input" with the account, the tool and what it is about to write. **Submit**
  approves it, **Decline** refuses it, and Claude then tells you the write was
  not made.

## ChatGPT

ChatGPT connects from OpenAI's servers and signs you in through the same page
on your Roster. The same two things have to be true first: a public `https`
address, and sign-in switched on.

In ChatGPT, open [Plugins](https://chatgpt.com/plugins), select the plus
button and then **Add custom MCP server**. Give it a name, enter the address of
your Roster, for example `https://roster.example.com/mcp`, and choose OAuth as
the authentication. OpenAI's menus change;
[their guide](https://developers.openai.com/plugins/deploy/connect-chatgpt) has
the current steps. ChatGPT then opens Roster's sign-in page: check that it is
on your Roster's own address, paste your token and select **Sign in**.

What is said above about Claude holds here too: you are the same person as in
every other client, the sign-in lasts 90 days, and you open the page only from
ChatGPT, right after asking it to connect.

**Approving changes from ChatGPT.** ChatGPT does not show MCP elicitation
prompts (seen in November 2026), so Roster cannot ask inside the chat. Instead
it answers with a link, and nothing is changed yet. Open the link: it is a page
on your Roster that names the account and everything that will be sent. Enter
your Roster token and select **Approve**, and Roster makes the change then; or
select **Decline**. The page can remember your browser for 30 days, so later
approvals are one click. A link works once and for ten minutes.

Approving in the chat does not count, because the model could write that
itself, and the page asks for your token because the model does not have it.
See [Approval links](#approval-links) below.

## Codex

With a token, in `~/.codex/config.toml`:

```toml
[mcp_servers.roster]
url = "http://127.0.0.1:8080/mcp"
bearer_token_env_var = "ROSTER_TOKEN"
```

Set `ROSTER_TOKEN` in the environment Codex starts from.

Or sign in through the page, if sign-in is switched on (see
[Deployment](deployment.md#sign-in-from-the-claude-apps-and-chatgpt)): leave
out `bearer_token_env_var` and run `codex mcp login roster`, or select
**Authenticate** next to the server in the Codex app. Your browser opens
Roster's sign-in page, which says you are sent back to "an app on this computer
that calls itself “Codex”". Paste your token there.

**Changes are approved on a page here too.** Seen in November 2026 with the
ChatGPT desktop app, which signs in this way under the name "Codex": signing in
and reading work, and the app does not show MCP elicitation prompts. Each
change comes back as an [approval link](#approval-links), as in ChatGPT.

See the [Codex MCP documentation](https://developers.openai.com/codex/mcp).

## Cursor

In `~/.cursor/mcp.json` (every project) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "roster": {
      "url": "http://127.0.0.1:8080/mcp",
      "headers": {
        "Authorization": "Bearer ${env:ROSTER_TOKEN}"
      }
    }
  }
}
```

`${env:ROSTER_TOKEN}` reads the token from an environment variable, so it does
not sit in the file. Set `ROSTER_TOKEN` in the environment Cursor starts from.

See the [Cursor MCP documentation](https://cursor.com/docs/mcp).

## VS Code

In `.vscode/mcp.json`, or your user-level MCP configuration:

```json
{
  "inputs": [
    {
      "id": "roster-token",
      "type": "promptString",
      "description": "Roster API token",
      "password": true
    }
  ],
  "servers": {
    "roster": {
      "type": "http",
      "url": "http://127.0.0.1:8080/mcp",
      "headers": {
        "Authorization": "Bearer ${input:roster-token}"
      }
    }
  }
}
```

VS Code asks for the token the first time the server starts and stores it
securely, so it never appears in the file.

See the
[VS Code MCP documentation](https://code.visualstudio.com/docs/agents/reference/mcp-configuration).

## Other clients

Use the client's own way of adding a remote (HTTP) MCP server, with the URL and
the `Authorization` header above. Check its documentation for whether it
supports elicitation; if it does not, reading works and writes are refused.

**Clients that can only sign in with OAuth.** Some clients add a server by URL
and expect it to offer an OAuth sign-in, with no way to send a fixed header.
With sign-in switched on, Roster signs in two kinds:

- **Desktop apps** that open your browser and wait on your own computer for the
  answer (an address like `http://127.0.0.1:<port>/…`), as Codex does. The
  sign-in page says you are sent back to "an app on this computer". The name
  next to it is the one the app gave itself, so check that it is the app you
  just asked to connect.
- **The Claude apps and ChatGPT**, which are sent back to their makers' fixed
  addresses.

A web app with any other return address is refused, so it cannot use Roster
yet. Adding one needs the fixed return address its maker documents.

## Approval links

A client that cannot show Roster's confirmation prompt (ChatGPT, for one) gets a
link for each change instead of a refusal, when sign-in is switched on. The
change waits until you decide it on that page:

- The page lists the account, the tool and every argument, in full.
- It asks for your Roster token, or recognises a browser where you entered it
  in the last 30 days. Someone else's token is refused, and the change keeps
  waiting for you.
- **Approve** makes the change and says whether the app accepted it.
  **Decline** drops it. Either way the link is then spent.
- A link expires after ten minutes, and a restart of Roster drops it. Nothing
  is changed for a link that expires.

Your assistant does not learn the outcome by itself. Ask it to check, for
example to list your drafts.

A remembered browser can approve for you for 30 days, so do not tick the box on
a computer you share. Replacing your token makes every browser forget it.

## What the assistant sees

Once connected, Roster offers these tools.

**Managing accounts**

| Tool                        | What it does                                                                                             |
| --------------------------- | -------------------------------------------------------------------------------------------------------- |
| `roster_list_accounts`      | Lists your connected accounts: app, name, email, status and write mode.                                  |
| `roster_list_providers`     | Lists the apps this Roster can connect.                                                                  |
| `roster_connect_account`    | Starts connecting an account. Returns a link for you to open.                                            |
| `roster_disconnect_account` | Removes an account and revokes Roster's access at the provider. Asks you first.                          |
| `roster_rename_account`     | Gives an account a new name, for example `work` to `acme`. It stays connected. Asks you first.           |
| `roster_set_account_mode`   | Makes an account `read-only`, `trusted` (writes without asking) or back to `ask`. Always asks you first. |

**Using accounts.** Each connector adds its own tools, such as
`linear_list_issues` or `gmail_search_threads`. Every one takes an `account`
argument, the name you gave the account, so a call always says which account it
acts on. The full list is in [Connectors](connectors.md).

**`roster_call`** forwards a call to any tool of the provider's own MCP server
by name, including ones Roster does not list. Because Roster cannot tell
whether such a tool reads or writes, it always asks you first.

You never need to name these tools yourself. Say what you want and which
account you mean.

## Good to know

- **A session ends when Roster restarts.** After an upgrade or a restart, your
  client may report that the session was not found. Reconnect the server in the
  client (in Claude Code: `/mcp`, then reconnect) and carry on. Connected
  accounts are not affected.
- **Idle sessions close after 30 minutes.** The client opens a new one the next
  time it connects.
- **There are limits on how fast Roster forwards calls,** to contain a runaway
  loop: 120 calls a minute per person, 60 per account, and 10 writes per
  account. A call over the limit is refused with a message saying when to try
  again.

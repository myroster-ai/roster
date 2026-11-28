# Connecting your assistant

Roster is an MCP server. Anything that can talk to a remote MCP server can use
it, as long as it can do three things:

1. **Connect over Streamable HTTP** to `<your Roster address>/mcp`.
2. **Send a header** with every request: `Authorization: Bearer <your token>`.
3. **Show elicitation prompts.** This is how Roster asks you to approve a write.
   A client without it can still read; every write is refused, never performed
   silently.

Your token is the one `roster token <name>` printed, starting with `rst_`. It
is a password: it lets its holder use your connected accounts through Roster.
Keep it out of files you commit or share.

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

Roster is developed and tested with Claude Code, which shows the approval
prompt for writes. When Claude Code runs without a person in front of it
(headless or in CI), it cannot show the prompt, so writes are refused there.

See the [Claude Code MCP documentation](https://code.claude.com/docs/en/mcp).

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

**Clients that can only sign in with OAuth.** Some clients, including the
connector settings in the Claude desktop and web apps, add a remote server by
URL and expect it to offer an OAuth sign-in. They cannot send a fixed header, so
they cannot use Roster yet. OAuth sign-in is on the roadmap.

## What the assistant sees

Once connected, Roster offers these tools.

**Managing accounts**

| Tool                        | What it does                                                                    |
| --------------------------- | ------------------------------------------------------------------------------- |
| `roster_list_accounts`      | Lists your connected accounts: app, name, email and status.                     |
| `roster_list_providers`     | Lists the apps this Roster can connect.                                         |
| `roster_connect_account`    | Starts connecting an account. Returns a link for you to open.                   |
| `roster_disconnect_account` | Removes an account and revokes Roster's access at the provider. Asks you first. |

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

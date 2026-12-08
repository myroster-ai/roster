# Getting started

This installs Roster on one machine with Docker Compose, creates your API
token, and connects a first account. It takes about ten minutes.

When you are done, Roster runs at `http://127.0.0.1:8080` and can be reached
only from that machine. To use it from other machines, continue with
[Deployment](deployment.md) afterwards.

## What you need

- Docker with the Compose plugin (`docker compose version` prints a version).
- `openssl`, to generate secrets. macOS and most Linux systems have it.
- An MCP client. These instructions use Claude Code; others are in
  [Connecting your assistant](clients.md).

## 1. Get the Compose file

```sh
mkdir roster && cd roster
curl -fsSLO https://github.com/myroster-ai/roster/releases/latest/download/compose.yaml
```

It starts three things: a Postgres database that nothing outside can reach, a
one-off `migrate` step that creates or updates the schema, and the Roster
gateway itself.

## 2. Create `.env`

Compose reads its settings from a file called `.env` next to `compose.yaml`.
This generates the four secrets Roster needs:

```sh
cat > .env <<EOF
POSTGRES_PASSWORD=$(openssl rand -hex 32)
ROSTER_APP_DB_PASSWORD=$(openssl rand -hex 32)
ROSTER_REFRESHER_DB_PASSWORD=$(openssl rand -hex 32)
ROSTER_MASTER_KEY=$(openssl rand -base64 32)
ROSTER_TOKENS=
EOF
chmod 600 .env
```

| Setting                        | What it is                                                      |
| ------------------------------ | --------------------------------------------------------------- |
| `POSTGRES_PASSWORD`            | The database owner. Used only by the `migrate` step.            |
| `ROSTER_APP_DB_PASSWORD`       | The gateway's own database role, which can do far less.         |
| `ROSTER_REFRESHER_DB_PASSWORD` | A second limited role, used only to refresh tokens.             |
| `ROSTER_MASTER_KEY`            | The key that encrypts every provider token before it is stored. |
| `ROSTER_TOKENS`                | Who may sign in. You fill this in next.                         |

**Back up `ROSTER_MASTER_KEY` now,** in a password manager or wherever you keep
secrets, and not in the same place as your database backups. Without it the
stored tokens cannot be decrypted and every account has to be connected again.
With it and a copy of the database, anyone can read them.

Prefer a file with every option explained? Download the template instead and
fill it in by hand:

```sh
curl -fsSL https://github.com/myroster-ai/roster/releases/latest/download/env.example -o .env
```

## 3. Create an API token

Each person who uses this Roster gets their own token. The name you give it is
who they are: it owns the accounts they connect.

```sh
docker run --rm ghcr.io/myroster-ai/roster token alice
```

```
Token for "alice". It is shown once and stored nowhere — copy it now:

  rst_…

Add this entry to ROSTER_TOKENS (separate entries with commas), then restart Roster:

  alice:sha256:…
```

Two things come out:

- **The token** (`rst_…`). It goes into your MCP client in step 5. Roster does
  not keep it, so copy it now.
- **The entry** (`alice:sha256:…`). It is a hash of the token, safe to store.
  Open `.env` and put it after `ROSTER_TOKENS=`.

For several people, run the command once per person and separate the entries
with commas: `ROSTER_TOKENS=alice:sha256:…,bob:sha256:…`.

## 4. Start Roster

```sh
docker compose up -d
```

Check that it is running:

```sh
curl http://127.0.0.1:8080/healthz
# {"ok":true,"service":"roster"}
```

Then read what it says about itself:

```sh
docker compose logs roster
```

Among the first lines you should see:

```
Vault key: master key from ROSTER_MASTER_KEY.
Account store: Postgres (DATABASE_URL).
Tenant isolation: Postgres RLS ENFORCED for role "roster_app".
Roster gateway listening on :8080
```

If Roster refuses to start, the last line of the log says which setting to
change. It never guesses: an unsafe or ambiguous configuration is always an
error.

## 5. Add Roster to your assistant

With Claude Code:

```sh
claude mcp add --transport http roster http://127.0.0.1:8080/mcp \
  --header "Authorization: Bearer rst_your_token_here"
```

Start Claude Code and run `/mcp`; `roster` should be listed as connected.

## 6. Connect an account

Ask:

> Connect my Linear account and call it "work".

The assistant calls `roster_connect_account` and gives you a link. The link
works once and expires after five minutes. Open it in your browser: you land on
Linear's own approval page. Approve, and Roster shows a page confirming which
account was connected and under which name.

Now use it:

> List the open issues assigned to me in work.

Connect a second account under another name, and switch between them just by
saying which one you mean:

> Connect another Linear account as "acme".
>
> Which issues in acme are overdue?

When the assistant wants to change something, for example create an issue,
Roster shows you a prompt that names the account and what will be written.
Nothing happens until you accept it.

Linear, Cloudflare, Craft, Notion, ClickUp and Stacklist need no setup. Gmail needs an OAuth client that you create in
Google Cloud first: see [Connectors](connectors.md).

## Everyday commands

```sh
docker compose logs -f roster     # follow the log
docker compose restart roster     # after changing .env, use: docker compose up -d
docker compose down               # stop (your data stays in the volume)
```

To upgrade, back up or uninstall, see [Deployment](deployment.md).

## If something does not work

**The client says "unauthorized" or 401.** The token in your client does not
match an entry in `ROSTER_TOKENS`. Check that you pasted the whole token, that
the entry is in `.env`, and that you ran `docker compose up -d` after editing
it. `docker compose logs roster` shows a line for each rejected token and why.

**Roster exits right after starting.** Read the last lines of
`docker compose logs roster`. The message names the setting.

**`migrate` fails.** `docker compose logs migrate` shows why. Changing
`POSTGRES_PASSWORD` after the first start is the usual cause: Postgres only
reads it when the database is first created.

**The connect link says it has expired.** Links last five minutes and work
once. Ask the assistant to connect again for a fresh one.

**A write is refused with "cannot show a confirmation prompt".** Your MCP
client does not support elicitation, which is how Roster asks you. Reading
still works. See [Connecting your assistant](clients.md).

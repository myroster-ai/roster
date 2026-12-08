# How it works

What Roster is made of, what happens when your assistant uses an account, how
the tokens are protected, and where that protection ends.

## The pieces

```
 Your assistant                Roster (your server)                 The apps
┌──────────────┐   API token   ┌────────────────────┐  the account's  ┌──────────────┐
│  MCP client  │ ────────────▶ │      gateway       │ ──── token ───▶ │ Linear MCP   │
│ (Claude Code,│ ◀──────────── │                    │ ◀────────────── │ Cloudflare   │
│  Cursor, …)  │    results    └─────────┬──────────┘     results     │ Craft        │
└──────────────┘                         │                            │ Notion       │
                                         │                            │ ClickUp      │
                                         │                            │ Stacklist    │
                                         │                            │ Gmail API    │
                                encrypted tokens only                 └──────────────┘
                                         ▼
                                ┌────────────────────┐        ┌─────────────────────┐
                                │      Postgres      │        │ master key, held    │
                                └────────────────────┘        │ outside the database│
                                                              └─────────────────────┘
```

- **The gateway** is one process. It is an MCP server to your assistant, and an
  MCP client to Linear, Cloudflare, Craft, Notion, ClickUp and Stacklist.
- **Postgres** stores the connected accounts. Tokens are stored encrypted.
- **The master key** is what decrypts them. It lives in the gateway's
  environment, or in Google Cloud KMS, and never in the database.
- **The apps** are reached through their own official remote MCP servers where
  anyone can use them: Linear, Cloudflare, Craft, Notion, ClickUp and Stacklist. Gmail is the exception. Google's Gmail
  MCP server is a preview that each Google Cloud project must be enrolled in, so
  Roster calls the regular Gmail API instead, for its nine tools only.

There is nothing else: no hosted service, no account with us, no telemetry.

## What happens on a call

You say: _"List my open issues in work."_ The assistant calls
`linear_list_issues` with `account: "work"`.

1. **Who is calling?** The gateway hashes the API token on the request and
   looks for it in `ROSTER_TOKENS`. The matching entry's name, say `alice`, is
   the owner. No match, no access. The owner is never taken from anything else
   on the request: not a header, not a tool argument.
2. **Is this too fast?** Three rate limits are checked, before any database work.
3. **Which account?** The gateway looks up the Linear account named `work`
   among alice's accounts. The database itself restricts the query to alice's
   rows. The stored token is decrypted in memory, and renewed first if it is
   about to expire.
4. **Is it a write?** Reading skips this. For a write, the gateway asks you to
   approve and waits. Nothing is sent to the provider before you accept.
5. **Forward.** The call goes to Linear's MCP server with that token. The answer
   comes back through the gateway to the assistant, after passing through
   redaction. It is not stored.

The assistant sees tool names, account names and results. It never sees a
token, and there is no tool that returns one.

## Signing in

There are no usernames or passwords. Whoever runs Roster creates a token for
each person (`roster token alice`) and lists a hash of it in the configuration.

- A token is `rst_` followed by 32 random bytes. It is generated, never chosen,
  and Roster rejects anything that does not have exactly that shape.
- The configuration holds a SHA-256 hash of each token. That is safe for a
  random 256-bit value: there is nothing to guess. The file leaking does not
  let anyone sign in.
- The owner of an account is derived from the token's **name**. Replacing
  alice's token leaves her accounts where they are.

Roster refuses to start in any configuration where it could be reached without
a valid token, including the mistakes that are easy to make: tokens over plain
`http` on a public address, or development mode switched on outside a
developer's machine.

### From an app that cannot send a token

The Claude desktop and web apps and ChatGPT cannot be handed a token. They sign in the
OAuth way: send the person to a page, receive a code, trade the code for
tokens. Roster can be that page, when whoever runs it switches it on
(`ROSTER_SIGN_IN_KEY`).

- The person pastes their Roster token into the page. It is checked exactly as
  it is on a request, so signing in proves the same thing as sending the token,
  and leads to the same owner.
- The code goes to Claude's or ChatGPT's address, which are fixed in the code,
  or to a port on the person's own computer, where a desktop app such as Codex
  waits for it (RFC 8252). An app cannot add any other address. A desktop app's
  client id carries its name and return addresses, signed with
  `ROSTER_SIGN_IN_KEY`, so registering one stores nothing. Only the app that
  started the sign-in can trade the code in (PKCE), within a minute, once.
- The app gets an access token for an hour and a refresh token that renews it
  until the sign-in ends, 90 days after it began.
- Both are signed with `ROSTER_SIGN_IN_KEY` and carry a fingerprint of the
  person's entry in the configuration. Roster stores neither. A token is
  accepted while its signature holds and the person's API token is still the
  one they signed in with.

## Connecting an account

1. The assistant calls `roster_connect_account`. Because that call carried your
   token, Roster knows whose account this will be. It prepares the provider's
   sign-in address and keeps it on the server.
2. It returns a link to Roster itself containing a one-time ticket. The link
   works once and expires after five minutes.
3. You open it. Roster shows whose Roster the account will join, the provider
   and the name, and you press Continue. Only then does it send your browser
   to the provider, where you sign in and approve. Roster never sees your
   password for the provider.
4. The provider sends your browser back to Roster with a code. Roster exchanges
   it for tokens, finds out which account they belong to, encrypts them and
   stores them under the name you chose.

Roster uses the standard OAuth authorization-code flow with PKCE. For Linear and
Cloudflare it registers itself with the provider automatically. Google does not
allow that, which is why Gmail needs an OAuth client you create.

Opening the link does not use it up: link previews in chat apps fetch links as
soon as they are pasted, and must not spend it. Pressing Continue does. The page
names you because of the one thing to be aware of: until it is used or expires,
the link is all that is needed to finish the connection. Someone else who opened
it first could connect _their_ account under your name for it. They would gain
nothing of yours, but you would be looking at their data. The page tells them
whose Roster it is, and `roster_list_accounts` shows the email of every
connected account, so check it after connecting.

Pressing Continue also gives your browser a cookie for this one connection.
When the provider sends a browser back, Roster connects straight away only if
it carries that cookie. Any other browser, whether yours on another device or
someone's you sent the provider's page to, gets a page that names whose Roster
the account joins, and nothing is saved until the person presses Connect there.
So a provider's page forwarded to someone else cannot quietly put their account
under your name.

## How tokens are stored

Each provider token is encrypted on its own, using envelope encryption:

1. A fresh random 256-bit key is generated for this one token.
2. The token is encrypted with it, using AES-256-GCM. The encryption also
   covers which token it is: the owner, the provider, the provider's id for the
   account, and whether it is the access or the refresh token.
3. That key is itself encrypted ("wrapped") by the master key.
4. The database receives the encrypted token and the wrapped key. Nothing else.

To read a token back, the gateway needs the master key to unwrap step 3. So:

- **A copy of the database alone is useless.** This is the property the design
  exists for. Backups, replicas and a leaked dump contain nothing usable.
- **A token copied to another row does not decrypt.** Someone who can change
  the database but has no key cannot move another person's encrypted token into
  their own row and have Roster use it for them. A token stored before this
  check existed is still read, and is rewritten with it the next time its
  account refreshes or is reconnected.
- **With `ROSTER_MASTER_KEY`,** the master key is in the gateway's environment.
  Someone who takes the database _and_ the server's environment has everything.
- **With Google Cloud KMS,** the master key never leaves Google. The gateway
  asks KMS to unwrap each small key, using a credential that can do only that.
  Taking the server's environment gives an attacker the ability to ask KMS,
  which you can revoke and audit, and not the key.

## Keeping people apart

One install can serve several people. Their accounts are separated twice:

- **In Roster's code.** Every query includes the owner.
- **In the database.** Postgres row-level security restricts the gateway's
  database role to rows whose owner matches the current request. A query that
  forgot the owner would return that person's rows, or none, and never everyone's.

The gateway's database role is also limited in what it can do at all: it cannot
delete rows, change the schema or read the token-refresh log. The role that
creates the schema is used only by the `migrate` step, and the gateway is never
given its password.

At startup the gateway checks that row-level security is really in force for the
role it connected as, and refuses to start when it is not. This matters because
Postgres silently skips those rules for superusers and table owners; an install
connected as the wrong role would look protected and not be. Dev mode, and an
operator who sets `ROSTER_ALLOW_UNENFORCED_RLS=1`, start anyway with a warning
in the log (see [Database roles](configuration.md#database-roles)).

## Approving writes

Tools that change something are marked as writes. Before one runs, Roster sends
a prompt to **you** through your MCP client (the MCP feature is called
elicitation):

```
Roster is about to perform a WRITE on work (alice@example.com).
Tool: linear_create_issue
Arguments (2): team: ENG · title: Login button does nothing on Safari
Approve? Tired of these? Tell your assistant: trust linear work
```

- The prompt names the account first, because with several accounts the typical
  mistake is the right action in the wrong place.
- It is four lines at most, because a terminal client shows about that much and
  hides the rest. The arguments share one line, shortest first, after a count
  of them, so a line the terminal cuts short still shows that more follow. A
  long value is cut in the middle, keeping its end (the end of a path names the
  thing acted on), and says how much is not shown, as `…[412 not shown]…`.
  What you approve is the whole call, not the part on screen. Line breaks
  inside a value are removed, and so are invisible characters (such as a
  right-to-left override, which can make an address read backwards), so
  nothing an argument contains can add to the prompt, push part of it out of
  view, or read as something else. The approval page removes them too.
- After you approve, Roster reads the account again before writing. If it was
  made read-only meanwhile, or its name now belongs to another account, the
  write is not made. Changing an account's mode, renaming and disconnecting
  check the same, so a disconnect cannot land on another account that took
  the name. All of this holds for a change approved on the approval page.
- A write tool takes only the arguments it declares. Anything else is refused
  before you are asked, because the provider might act on it: Linear's tool
  behind `linear_create_issue` updates an existing issue when given an `id`.
- The last line says how to stop the prompts for that account: trust it (see
  "Trusted accounts" below). It is left off where trust would not skip the
  prompt: `roster_call`, and renaming, disconnecting or changing the mode of an
  account.
- Anything except accepting is a refusal: declining, closing the prompt, not
  answering within 4 minutes, a dropped connection. When nobody answers, the
  assistant is told it can offer to trust the account. Four minutes is long
  enough to come back from another window, and shorter than the 5 minutes after
  which Railway closes a response that sends nothing; a proxy of your own in
  front of Roster may need the same allowance.
- A client that cannot show prompts never gets a write made without asking.
  With sign-in on, Roster answers it with a one-time link to a page on this
  Roster that shows the same account, tool and arguments, and the change is
  made only when the person approves it there. The page asks for the person's
  API token, or a cookie their browser keeps after they entered it (signed,
  HttpOnly, 30 days, void once the token is replaced), because the model may be
  able to open the link but holds neither. Someone else's token is refused and
  the change keeps waiting. Five attempts that do not prove who is deciding (a
  wrong token, or a passkey answer that does not confirm it) drop the change,
  and nothing is changed. Without sign-in, such a client is refused every
  write. For a person with a passkey the page asks for the passkey instead (see
  "Approving with a passkey" below).
- The same step guards disconnecting an account, and `roster_call`, which can
  reach tools Roster knows nothing about. For `roster_call` the prompt names the
  provider's tool that is about to run.

The model itself cannot answer the prompt: it goes to the client, which shows
it to you. That is the point of using elicitation rather than a "confirm"
argument the model could simply set. An assistant that can read your API token
can still get around it, by running a client of its own; a passkey closes that
(see "Approving with a passkey" below).

### Read-only accounts

The prompt only helps if someone reads it. For an account you only want to
read from, set its write mode to `read-only`:

```
roster_set_account_mode  provider: gmail · account: work · mode: read-only
```

From then on every write to that account, `roster_call` included, is refused
before anyone is asked, and the assistant is told the account is read-only.
A wrong account pick then costs a refused call, not a prompt approved out of
habit. Reading still works, and the other accounts of the same app are not
affected.

- `ask` is the default and behaves as described above.
- Changing the mode asks you first, in both directions, so a model misled by
  something it read cannot unlock an account by itself.
- A change already waiting on its approval page is refused if the account
  becomes read-only before it is approved.
- For Gmail, read-only also means no drafts, since saving a draft is a write.
- Disconnecting and connecting an account again starts it at `ask`.

### Trusted accounts

An agent that works through a project makes many changes in a row, and a prompt
for each one stops it every time. For the account it works in, set the write
mode to `trusted`:

```
roster_set_account_mode  provider: linear · account: work · mode: trusted
```

That asks you once, in words that say what it does ("set the WRITE MODE to
TRUSTED, so changes AND DELETES go through WITHOUT ASKING"). From then on the
account's own write tools, such as `linear_update_issue` or
`linear_create_document`, run without a prompt, until you set the mode back to
`ask`. That includes the deletes a connector lists, such as
`linear_delete_comment`.

- `roster_call` still asks on a trusted account. It reaches any tool the app
  has, and Roster cannot tell what an unlisted tool does.
- Renaming, disconnecting and changing the mode of any account still ask, so a
  model cannot trust another account, or keep this one trusted, by itself.
- Arguments are still checked: a write that leaves out a required argument or
  adds one the tool does not take is refused, prompt or not.
- Other accounts, including other accounts of the same app, keep asking.
- Nothing stops a wrong change on a trusted account before it happens: the
  prompt was what did that. Trust only the account the agent is meant to change.

### Approving with a passkey

The prompt guards against a model that cannot reach your API token. An
assistant that can read it, such as one with a shell on the machine where your
client keeps it, can open a session of its own and answer the prompt, or
approve on the approval page with the token. A passkey closes that.

Once you register one, every change of yours goes to the approval page: writes,
`roster_call`, and changing the mode of, renaming or disconnecting an account.
The assistant gives you the link; the page names the account and every
argument, as the prompt does, and asks for the passkey (Face ID, Touch ID,
Windows Hello, your phone or a security key). Your API token, a remembered
browser and the prompt no longer approve anything, so an assistant that can
read your token still cannot approve its own changes. Declining asks for the
passkey too. (Anyone holding the link can still make a change fail, which
leaves it undone: five attempts that do not confirm it drop it.)

- It needs sign-in on (`ROSTER_SIGN_IN_KEY` and `ROSTER_PUBLIC_URL`), because
  the approval page comes with it. If sign-in is turned off while someone has a
  passkey, their changes are refused, not sent back to the prompt.
- To register one, whoever runs Roster runs `roster passkey <name>` (see
  [Deployment](deployment.md#passkeys)) and gives you the link it prints. It
  works once, for 15 minutes. Open it yourself, never through an assistant.
  Only a link made with the server's sign-in key registers a passkey: an
  assistant holding your token could otherwise register one of its own first.
- A lost passkey is replaced with `roster passkey <name> --reset`: the link
  registers a new passkey and removes the old ones in the same step, so the
  token never approves changes in between. `--off` removes them all and turns
  passkey approval off; changes that were already waiting for a passkey still
  need one. Each link works once.
- Trusted accounts still run their own write tools without asking. The page
  that registers a passkey lists them; trusting one afterwards, or setting one
  back to `ask`, asks for the passkey.
- A passkey's answer works once, for the change it was asked for, for 5
  minutes, and only from this Roster's address. One that belongs to someone
  else, or that was given without your face, finger or PIN, is refused, and so
  is one whose use counter went backwards, as a copied authenticator's would.
- Roster stores only the passkey's public key, behind the same per-person
  row-level security as connected accounts.

## Rate limits

Approval stops one unintended write. It does not stop an assistant that has
been misled, for example by instructions hidden in a document it read, from
quietly reading a whole account one harmless call at a time. So every forwarded
call counts against three budgets:

| Budget              | Limit          |
| ------------------- | -------------- |
| Per person          | 120 per minute |
| Per account         | 60 per minute  |
| Per account, writes | 10 per minute  |

Roster's own tools count against the per-person budget too, and the ones that
ask you first (changing an account's mode, renaming, disconnecting) have their
own, tighter one: 5 in a row, then 2 a minute. A prompt that keeps coming back
ends up approved out of habit. Unfinished connections and connect links are
capped at 20 per person; past that, the oldest stops working.

These are far above what a person working with an assistant needs, and far below
what copying out a large account needs.

## Keeping secrets out of logs and results

Every log line, every error message and every result passed back to the
assistant goes through redaction, which removes anything shaped like a
credential: provider tokens of each connected app, Roster's own tokens,
passwords inside connection addresses. Each connector declares the shapes of its
provider's tokens, and tests check that a planted token cannot get through.

## Keeping accounts connected

Provider tokens expire: Linear's after a day,
Google's and Cloudflare's after an hour. Roster renews a token when the account is used and the
token is close to expiring.

Some providers issue a new refresh token every time, and the old one stops
working. Two renewals at once would then lock the account out, so Roster makes
sure only one renewal per account runs at a time, and other calls wait for it.

If a renewal is rejected, the account is marked `needs_reauth` and you connect
it again. If a renewal times out, Roster does not assume it failed, because the
provider may already have issued the new token; it marks the account
`verify_needed` and checks on the next use.

## What Roster does not protect against

Read these before deciding what to connect.

- **The master key and the database together.** Covered above. Keep them, and
  their backups, apart, or use KMS.
- **A stolen API token.** It works until you remove its entry. Its holder can
  read through that person's accounts, and can write if someone approves the
  prompt.
- **A stolen sign-in from the Claude apps or ChatGPT.** The tokens Roster issues
  to an app are held by its maker's servers, Anthropic's or OpenAI's. Whoever obtained one could use that person's
  accounts in the same way, for up to 90 days. Replacing the person's API token
  ends it. Roster cannot end one sign-in by itself, because it stores none.
- **An approval you did not read.** The prompt is the last check. Roster makes
  sure it is shown to a person and names the account; it cannot make that person
  read it. Accounts you only read from can be made read-only, which removes
  their prompt altogether.
- **A change on a trusted account.** Its own write tools run without a prompt,
  so a wrong change, or a change on the wrong trusted account, goes through.
  Trust only the accounts an agent is meant to change, and set them back to
  `ask` when it is done.
- **A client that approves for you.** If an MCP client answers prompts by
  itself, Roster cannot tell.
- **What the assistant does with what it reads.** Roster passes the app's answer
  to the assistant. Mail, messages and issues can contain text written to
  mislead an assistant. Rate limits and write approval narrow what such text can
  achieve; they do not remove the risk.
- **The provider's own access.** A connected account can do, through Roster,
  whatever its granted permissions allow and Roster's tools expose. Connect
  accounts with that in mind.
- **Someone with access to the server.** Whoever controls the machine controls
  Roster.

Further limits of the current version, such as running a single copy only, are
listed in [SECURITY.md](../SECURITY.md#what-roster-does-not-protect-against).

## Inspecting the tools

`roster stdio` speaks MCP on standard input and standard output. It lists every
tool this build can expose, including Gmail, and it does that with no database,
no API token and no network. A tool call comes back as an error. The mode is
there so a directory can read the list. It does not use an account, and it is
not a way to run Roster.

Logs go to standard error. Standard output carries the protocol only.

The gateway an assistant connects to is still `roster serve`, over HTTP, with
the configuration in [Deployment](deployment.md).

Every tool in the list carries MCP tool annotations:

- `readOnlyHint` is true exactly for the tools Roster does not ask about.
- `destructiveHint` is true for the tools that can delete or overwrite: the
  ones that update, delete, remove, move, merge or restore something (such as
  `linear_update_issue`, `clickup_delete_task` or `notion_move_pages`), and
  `cloudflare_change`, `craft_write`, `roster_call` and
  `roster_disconnect_account`. The tests hold the full list.
- `openWorldHint` is true for every tool that talks to a connected app.

They are hints for clients and directories. Roster does not rely on them: the
approval prompt and read-only accounts are decided on the server.

A directory that builds the repository itself (Glama does, on Debian with
Node 26) needs the bundle to see every dependency from one directory. The
release image does that with a hoisted production install. The same hoist, on
a normal install, is what works there. No environment variables are required.

```json
[
  "pnpm install --frozen-lockfile --config.shamefully-hoist=true",
  "pnpm --filter @roster/gateway-server run build"
]
```

```json
["node", "apps/gateway-server/dist/roster.mjs", "stdio"]
```

The `--filter` above only chooses which package to compile. The release image
also reinstalls with `--filter` and the hoist, for production dependencies
only, so the published image stays small. Copying that second install here
drops the compiler the build needs. Without the hoist on the install,
`node` cannot find packages such as `drizzle-orm` and the process never starts.

## Where things are in the code

| Path                               | What it is                                            |
| ---------------------------------- | ----------------------------------------------------- |
| `apps/gateway-server`              | The gateway: sign-in, sessions, approval, rate limits |
| `apps/gateway-server/src/stdio.ts` | Tool list over stdin/stdout, for a directory          |
| `packages/connectors/*`            | One folder per app                                    |
| `packages/connector-sdk`           | What a connector is, and the registry                 |
| `packages/vault`                   | Envelope encryption, the master key and KMS           |
| `packages/oauth`                   | Discovery, PKCE, connecting accounts                  |
| `packages/accounts`                | Connected accounts: connect, resolve, disconnect      |
| `packages/db`                      | Schema, database roles, row-level security            |
| `packages/redaction`               | Removing secrets from text                            |
| `packages/refresher`               | Token renewal                                         |
| `apps/website`                     | The project website                                   |

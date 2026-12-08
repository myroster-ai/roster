# Configuration

Roster is configured entirely through environment variables. With Docker
Compose they live in the `.env` file next to `compose.yaml`; after changing it,
run `docker compose up -d`.

Roster refuses to start when the configuration is unsafe or ambiguous, and the
message says which setting to change. A setting it would have to guess at is
always an error, never a default.

- [Settings](#settings)
- [API tokens](#api-tokens)
- [The master key](#the-master-key)
- [Google Cloud KMS](#google-cloud-kms)
- [Database roles](#database-roles)
- [Dev mode](#dev-mode)

## Settings

### With Docker Compose

These are the names used in `.env`. The fully commented template is
[`.env.example`](../.env.example).

| Setting                            | Required | What it is                                                                               |
| ---------------------------------- | -------- | ---------------------------------------------------------------------------------------- |
| `ROSTER_TOKENS`                    | yes      | Who may sign in. See [API tokens](#api-tokens).                                          |
| `ROSTER_MASTER_KEY`                | yes\*    | Encrypts stored tokens. See [The master key](#the-master-key).                           |
| `POSTGRES_PASSWORD`                | yes      | Password of the database owner. Used only by `migrate`.                                  |
| `ROSTER_APP_DB_PASSWORD`           | yes      | Password of the gateway's database role.                                                 |
| `ROSTER_REFRESHER_DB_PASSWORD`     | yes      | Password of the token-refresh database role.                                             |
| `ROSTER_PUBLIC_URL`                | no       | The `https` address people reach Roster on. Unset means this machine only.               |
| `ROSTER_SIGN_IN_KEY`               | no       | Turns on sign-in from the Claude apps and ChatGPT. See [Deployment](deployment.md).      |
| `ROSTER_PORT`                      | no       | Port on the host. Default `8080`.                                                        |
| `ROSTER_IMAGE`                     | no       | Which image to run. Default: the latest release.                                         |
| `ROSTER_OAUTH_GMAIL_CLIENT_ID`     | no       | Turns the Gmail connector on, together with its secret. See [Connectors](connectors.md). |
| `ROSTER_OAUTH_GMAIL_CLIENT_SECRET` | no       |                                                                                          |
| `ROSTER_KMS_KEY`                   | no\*     | A Google Cloud KMS key, used instead of `ROSTER_MASTER_KEY`.                             |
| `ROSTER_KMS_CREDENTIALS`           | no       | Service-account JSON for that key, inline.                                               |

\* Set exactly one of `ROSTER_MASTER_KEY` and `ROSTER_KMS_KEY`.

Generate database passwords with `openssl rand -hex 32`. They are placed inside
connection addresses, where characters such as `@ : / # ? %` would change the
meaning, so stay with hex. Use a different one for each.

### Without Compose

If you run the image some other way, or run from source, the gateway reads these
directly. The fully commented reference is
[`apps/gateway-server/.env.example`](../apps/gateway-server/.env.example).

| Setting                         | Used by            | What it is                                                                                                             |
| ------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `ROSTER_TOKENS`                 | `serve`, `passkey` | As above.                                                                                                              |
| `ROSTER_TOKEN`                  | `serve`, `passkey` | One token in plain form, for deploy templates. See [API tokens](#api-tokens).                                          |
| `ROSTER_TOKEN_NAME`             | `serve`, `passkey` | The name `ROSTER_TOKEN` signs in as. Default `me`.                                                                     |
| `DATABASE_URL`                  | `serve`            | Postgres connection for the gateway. Must enforce row-level security: the `roster_app` role.                           |
| `ROSTER_ALLOW_UNENFORCED_RLS`   | `serve`            | `1` starts Roster even when `DATABASE_URL` does not enforce row-level security. See [Database roles](#database-roles). |
| `ROSTER_REFRESHER_DATABASE_URL` | `serve`            | Connection as `roster_refresher`. Required once `DATABASE_URL` is `roster_app`.                                        |
| `ROSTER_MASTER_KEY`             | `serve`            | As above. Or `ROSTER_KMS_KEY`.                                                                                         |
| `ROSTER_PUBLIC_URL`             | `serve`, `passkey` | As above. Unset means `http://127.0.0.1:<PORT>`.                                                                       |
| `ROSTER_SIGN_IN_KEY`            | `serve`, `passkey` | As above.                                                                                                              |
| `PORT`                          | `serve`            | Port the gateway listens on. Default `8080`.                                                                           |
| `ROSTER_MIGRATE_DATABASE_URL`   | `migrate`          | Connection as the database **owner**. Falls back to `DATABASE_URL`.                                                    |
| `ROSTER_APP_DB_PASSWORD`        | `migrate`          | Password to give the `roster_app` role.                                                                                |
| `ROSTER_REFRESHER_DB_PASSWORD`  | `migrate`          | Password to give the `roster_refresher` role.                                                                          |

The connector and KMS settings are the same as in the first table.

### The `roster` command

The image's entry point is a single command:

```sh
docker run --rm ghcr.io/myroster-ai/roster help
```

| Command          | What it does                                                                                                                                                                                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serve`          | Starts the gateway. The default.                                                                                                                                                                                                    |
| `migrate`        | Creates or updates the database schema and sets the two role passwords.                                                                                                                                                             |
| `token <name>`   | Creates an API token. Needs no configuration and no running gateway.                                                                                                                                                                |
| `passkey <name>` | Prints a one-time link that registers a passkey for that person; `--reset` replaces theirs, `--off` removes them. Reads `ROSTER_TOKENS`, `ROSTER_SIGN_IN_KEY` and `ROSTER_PUBLIC_URL` only. See [Passkeys](deployment.md#passkeys). |
| `version`        | Prints the version.                                                                                                                                                                                                                 |

### `ROSTER_PUBLIC_URL`

The address people and providers reach Roster on, such as
`https://roster.example.com`. It matters for two reasons:

- After someone approves a connection, the provider sends their browser back to
  `<ROSTER_PUBLIC_URL>/connect/<provider>/callback`. It has to be exactly the
  address that works in a browser.
- It tells Roster whether it is exposed. With a public address, Roster insists
  on `https`: an API token is sent with every request, and Roster will not start
  on a plain `http` address that is not this machine.

Leave it unset to use Roster from the machine it runs on. If you change
`ROSTER_PORT`, also set `ROSTER_PUBLIC_URL=http://127.0.0.1:<port>`.

## API tokens

Roster knows who is calling by an API token. There are no user accounts and no
passwords: you, the person running Roster, hand each person a token.

**Create one**

```sh
docker run --rm ghcr.io/myroster-ai/roster token alice
```

The command prints the token (`rst_` followed by 43 characters) and an entry
`alice:sha256:<hash>`. Give the token to the person; put the entry in
`ROSTER_TOKENS`, separating entries with commas:

```sh
ROSTER_TOKENS=alice:sha256:9f2c…,bob:sha256:41ab…
```

Names are 1 to 64 characters: lowercase letters, digits, dot, dash and
underscore, starting with a letter or digit.

**What you should know about them**

- **Only hashes are stored.** `ROSTER_TOKENS` holds a SHA-256 hash of each
  token. If your `.env` leaks, nobody can sign in with what is in it. The token
  itself exists only where its owner keeps it.
- **Only generated tokens work.** Roster rejects anything that does not have the
  exact shape the `token` command produces, so a hand-made entry for a weak
  password cannot be used.
- **The name is the identity.** The accounts a person connects belong to their
  name, not to their token.

**Rotate a token:** run the command again for the same name and replace that
name's entry. The old token stops working; the person's connected accounts stay.

**Revoke a token:** remove the entry. The connected accounts stay in the
database, unused, and come back if you add an entry for that name again.

**Changes take effect** when Roster restarts: `docker compose up -d`.

**One token in plain form, for deploy templates.** A host that deploys from a
form, such as [Railway](deployment.md#on-railway), cannot run the `token`
command first. For that case Roster also reads `ROSTER_TOKEN`: one token in
plain form, which the template generates, signing in under
`ROSTER_TOKEN_NAME` (default `me`). It is held to the same rules: only the
shape the `token` command produces is accepted. It can sit next to
`ROSTER_TOKENS`, with its own name and its own token.

This is the one exception to "only hashes are stored", so choose it only where
you cannot run the command. On such a host the token sits in the host's
encrypted settings next to `ROSTER_MASTER_KEY`, which already unlocks every
stored account, so it adds little. Roster says at startup when it is in use.

Treat a token like a password. Whoever holds it can use that person's connected
accounts through Roster: read with them, and write with them once someone
approves the prompt.

**Apps that cannot send a token.** The Claude desktop and web apps and ChatGPT
sign in through a page on your Roster instead, where the person pastes this same token
once. That is off by default. See
[Sign-in from the Claude apps and ChatGPT](deployment.md#sign-in-from-the-claude-apps-and-chatgpt).

## The master key

Every provider token is encrypted before it is written to the database. The key
that protects them is `ROSTER_MASTER_KEY`: 32 random bytes, base64-encoded.

```sh
openssl rand -base64 32
```

- **Keep a copy.** If the key is lost, the stored tokens cannot be decrypted.
  Nothing else is lost, but every account has to be connected again.
- **Keep it away from your database backups.** A stolen database alone is
  useless. The database and the key together are every token.
- **It cannot be changed in place yet.** Starting Roster with a different key
  makes the existing accounts unreadable. If you need a new key, disconnect the
  accounts first, change the key, and connect them again.

## Google Cloud KMS

Optional. With KMS, the key that protects the tokens never reaches your server
at all: Roster asks Google to wrap and unwrap a small per-token key, and someone
who takes the server's whole environment still cannot decrypt the database.

Set `ROSTER_KMS_KEY` **instead of** `ROSTER_MASTER_KEY`; setting both is
refused. Choose before you connect accounts. Stored tokens are protected by
whichever was in use when they were written, so after switching an existing
install from one to the other, the accounts already stored cannot be read and
have to be connected again.

### Create the key

```sh
PROJECT=my-project            # a dedicated project keeps the audit log clean
LOCATION=global               # or a region near your server
gcloud config set project "$PROJECT"
gcloud services enable cloudkms.googleapis.com

# A key ring and a symmetric key that rotates every 90 days.
gcloud kms keyrings create roster --location "$LOCATION"
gcloud kms keys create vault \
  --location "$LOCATION" --keyring roster \
  --purpose encryption \
  --rotation-period 90d --next-rotation-time +p90d

# A service account used for nothing else.
gcloud iam service-accounts create roster-vault \
  --display-name "Roster token vault"

# Its only permission: encrypt and decrypt with this one key. Not the key ring,
# not the project.
gcloud kms keys add-iam-policy-binding vault \
  --location "$LOCATION" --keyring roster \
  --member "serviceAccount:roster-vault@$PROJECT.iam.gserviceaccount.com" \
  --role roles/cloudkms.cryptoKeyEncrypterDecrypter

# A credential for it, unless your server already has one (see below).
gcloud iam service-accounts keys create roster-vault.json \
  --iam-account "roster-vault@$PROJECT.iam.gserviceaccount.com"
```

### Point Roster at it

| Setting                  | Value                                                                    |
| ------------------------ | ------------------------------------------------------------------------ |
| `ROSTER_KMS_KEY`         | `projects/$PROJECT/locations/$LOCATION/keyRings/roster/cryptoKeys/vault` |
| `ROSTER_KMS_CREDENTIALS` | The **contents** of `roster-vault.json` on one line, not a path to it    |

In a Compose `.env` file, wrap the JSON in single quotes so it is taken
literally: `ROSTER_KMS_CREDENTIALS='{"type":"service_account",…}'`.

Name the key, not a key version. Delete `roster-vault.json` from disk once its
contents are in your settings.

`ROSTER_KMS_CREDENTIALS` can be left out where Google's Application Default
Credentials already exist, for example on a Google Cloud VM that runs as the
service account.

At startup Roster wraps and unwraps a test value with the key and refuses to
start if that fails, so a wrong key name or a missing permission shows up
immediately and not on the first connection:

```
Vault key: Google Cloud KMS — projects/…/cryptoKeyVersions/1 (wrap/unwrap probe passed).
```

### Rotation

Rotating the KMS key needs nothing from you. Each stored token records the key
version that protected it, and KMS picks the right one when decrypting, so rows
written under version 3 keep working after the key moves to version 4.

The one thing that breaks stored tokens is **disabling or destroying a key
version that rows still use**. Decryption then fails with a message naming the
version to re-enable.

Two things Roster does not do for you, both in the Google Cloud console: Data
Access audit logs for Cloud KMS are off by default, so turn them on if you want
a record of every decrypt; and there is no alert on unusual decrypt volume
unless you create one.

## Database roles

Roster's schema creates two database roles with as little access as each needs:

| Role               | May                               | May not                                        |
| ------------------ | --------------------------------- | ---------------------------------------------- |
| `roster_app`       | read and write connected accounts | delete rows, change the schema                 |
| `roster_refresher` | read accounts, update tokens      | create or delete an account, change the schema |

Neither role can `DELETE`. Disconnecting an account erases its tokens and marks
the row as removed, so nothing in Roster needs to delete.

The schema also has an `audit_log` and a `token_refresh_log` table, with the
same grants and row-level security. They are reserved: this version of Roster
writes nothing to them yet.

On top of that, Postgres row-level security restricts `roster_app` to the rows
of the person making the request. This is enforced by the database, not only by
Roster's queries.

**Docker Compose sets all of this up.** The `migrate` step runs as the database
owner, creates the roles and gives them the passwords from `.env`; the gateway
then connects as `roster_app` and is never given the owner's password. At
startup it reports what is in force:

```
Tenant isolation: Postgres RLS ENFORCED for role "roster_app".
Refresh sweep: permitted for role "roster_refresher".
```

**If Roster refuses to start with `Postgres row-level security is not
enforced`,** the gateway is connected as a role that bypasses row-level
security, typically the database owner or a superuser. Point `DATABASE_URL` at
`roster_app` (and `ROSTER_REFRESHER_DATABASE_URL` at `roster_refresher`). If the
reason given is a missing policy or row-level security switched off, the schema
has not been applied: run `roster migrate`. If you cannot use `roster_app` yet,
`ROSTER_ALLOW_UNENFORCED_RLS=1` lets it start
anyway: Roster still scopes every query to the caller, but the database no
longer backs that up, and the log says so with
`WARNING: Postgres RLS is NOT enforced`. Dev mode starts either way.

To use your own Postgres instead of the bundled one, see
[Deployment](deployment.md#using-your-own-postgres).

## Dev mode

For working on Roster itself. Dev mode replaces API tokens with a header that
anyone can set, so it is refused anywhere but a developer's machine: Roster will
not start in dev mode under `NODE_ENV=production` (which the container image
sets), with a `ROSTER_PUBLIC_URL` that is not this machine, or together with
`ROSTER_TOKENS`.

It is described in [CONTRIBUTING.md](../CONTRIBUTING.md#running-the-gateway-from-source)
and in `apps/gateway-server/.env.example`.

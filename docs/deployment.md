# Deployment

[Getting started](getting-started.md) leaves you with Roster on one machine,
reachable only from that machine. This page covers everything after that:
reaching it from elsewhere, upgrading, backing up, and running it on your own
Postgres.

- [Reaching Roster from other machines](#reaching-roster-from-other-machines)
- [Upgrading](#upgrading)
- [Backing up and restoring](#backing-up-and-restoring)
- [Using your own Postgres](#using-your-own-postgres)
- [Things to know before you rely on it](#things-to-know-before-you-rely-on-it)
- [Verifying the image](#verifying-the-image)
- [A checklist](#a-checklist)
- [Uninstalling](#uninstalling)

## Reaching Roster from other machines

The gateway itself speaks plain HTTP and Compose publishes it on `127.0.0.1`
only. That is deliberate: your API token travels with every request, so anything
further than the same machine has to go through an encrypted connection. Roster
refuses to start with a public address that is not `https`.

### Just for you: an SSH tunnel

If Roster runs on a server and only you use it, you do not need HTTPS or a
domain name. Forward the port:

```sh
ssh -N -L 8080:127.0.0.1:8080 you@your-server
```

and use `http://127.0.0.1:8080/mcp` in your client, exactly as on a local
install. A private network such as WireGuard or Tailscale works the same way.

### For several people: HTTPS with Caddy

You need a domain name that points at the server, and ports 80 and 443 open.
[Caddy](https://caddyserver.com) obtains and renews the certificate by itself.

Next to `compose.yaml`, create `compose.override.yaml`. Compose merges it in
automatically:

```yaml
services:
  caddy:
    image: caddy:2
    restart: unless-stopped
    ports:
      - '80:80'
      - '443:443'
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
      - caddy-config:/config
    depends_on:
      - roster

volumes:
  caddy-data:
  caddy-config:
```

and a file called `Caddyfile`, with your own domain:

```
roster.example.com {
	reverse_proxy roster:8080
}
```

Tell Roster its address, in `.env`:

```sh
ROSTER_PUBLIC_URL=https://roster.example.com
```

Then:

```sh
docker compose up -d
curl https://roster.example.com/healthz
```

Everyone now uses `https://roster.example.com/mcp` in their client. Accounts
connected earlier keep working. If you set up Gmail before, update the
redirect address in your Google OAuth client to the new one (see [Connectors](connectors.md)).

### Without opening ports: Cloudflare Tunnel

If the machine sits behind a home router, or you would rather not open ports 80
and 443, a tunnel gives Roster a public `https` address over a connection that
the machine itself opens. You need a Cloudflare account and a domain managed
there.

1. In the [Cloudflare dashboard](https://dash.cloudflare.com), go to
   **Networking → Tunnels** and create a tunnel. Choose **Docker** and copy the
   token out of the command it shows: the long string that starts with `eyJ`.
2. Under the tunnel's **Routes**, add a **Published application**. The hostname
   is the address you want, for example `roster.example.com`. The service URL
   is `http://roster:8080`.
3. Next to `compose.yaml`, create `compose.override.yaml`:

   ```yaml
   services:
     cloudflared:
       image: cloudflare/cloudflared:latest
       restart: unless-stopped
       command: tunnel --no-autoupdate run
       environment:
         TUNNEL_TOKEN: ${CLOUDFLARE_TUNNEL_TOKEN:?Set CLOUDFLARE_TUNNEL_TOKEN in .env}
       depends_on:
         - roster
   ```

4. In `.env`:

   ```sh
   CLOUDFLARE_TUNNEL_TOKEN=eyJ…
   ROSTER_PUBLIC_URL=https://roster.example.com
   ```

5. Start it and check:

   ```sh
   docker compose up -d
   curl https://roster.example.com/healthz
   ```

Two things to know:

- **Do not use a "quick tunnel"** (`cloudflared tunnel --url …`, an address
  ending in `trycloudflare.com`). Quick tunnels
  [hold streamed responses back](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/),
  and a streamed response is how Roster's approval prompt reaches you. Reading
  would work and every write would time out.
- **The tunnel token is a secret.** Whoever holds it can run your tunnel. Keep
  it in `.env` with the others.

### Another reverse proxy

Anything that terminates TLS and forwards to `127.0.0.1:8080` works, if it:

- **does not buffer responses.** To ask you to approve a write, Roster sends a
  message down a connection that stays open (`text/event-stream`). A proxy that
  holds the response back until it is complete breaks approvals;
- **allows long-lived, idle connections,** for the same reason. Timeouts of a
  minute or less will cut prompts off;
- **passes the `Authorization` and `Mcp-Session-Id` headers through** unchanged.

Roster does not read `X-Forwarded-*` headers, so there is nothing to configure
for those.

### Sign-in from the Claude apps and ChatGPT

Claude Code, Cursor and VS Code send a person's API token with every request.
The Claude desktop and web apps and ChatGPT cannot be given one. They connect
from their makers' servers, and they sign a person in by sending them to a page on
your Roster. That page does not exist until you switch it on. Desktop apps that
sign in the same way, such as Codex, can use it too: they are sent back to the
person's own computer.

**You need** Roster on a public `https` address with nothing after the host
name: `https://roster.example.com`, not `https://example.com/roster`. It has to
be reachable from the internet on port 443. A Roster that only your laptop or
your VPN can reach cannot be used from these apps.

**Switch it on** with a key of its own, in `.env`:

```sh
ROSTER_SIGN_IN_KEY=…        # openssl rand -base64 32
```

and `docker compose up -d`. The log then says
`Auth: sign-in from the Claude apps and ChatGPT is on` and gives the address
to add in the app. The steps for each person are in
[Connecting your assistant](clients.md#claude-desktop-and-web-apps) and
[ChatGPT](clients.md#chatgpt).

**What it adds.** A sign-in page at `/authorize`, and the addresses an app uses
to find and finish a sign-in: `/register`, `/token`, `/sign-in` and two
documents under `/.well-known/`. They answer without a token, because they are
how an app obtains one. None of them exists while the key is unset.

**How it works,** so that you can judge it:

- A person signs in by pasting their Roster API token into the page, once.
  Nothing else signs anyone in: there are no passwords, and an app cannot say
  who it is acting for.
- The page only ever sends a person back to `claude.ai` or `chatgpt.com`, each
  at the one address its maker documents. An app that returns anywhere else is
  refused before the page is shown.
- The app receives an access token that lasts an hour, and renews it for 90
  days. Then the person signs in again.
- A sign-in ends with the API token it was made with. Replace or remove a
  person's entry in `ROSTER_TOKENS` and restart: their apps are signed out,
  together with everything else that used the old token.
- Roster keeps no record of sign-ins. They survive a restart, and there is
  nothing more to back up. The other side of that: you cannot end one sign-in
  and keep the person's API token. To cut an app off, replace the token.
- `ROSTER_SIGN_IN_KEY` is what the sign-ins are signed with, so whoever holds
  it can sign in as anyone listed in `ROSTER_TOKENS`. Keep it as secret as the
  master key. Replacing it signs everybody out of the apps at once and changes
  nothing else. It must not be the same key as `ROSTER_MASTER_KEY`; Roster
  refuses to start if it is.

### Passkeys

With sign-in on, a person can register a passkey, and from then on approves
every change on the approval page with it. Their API token and their
assistant's prompt no longer approve anything, so an assistant that can read
the token cannot approve its own changes. See
[Approving with a passkey](how-it-works.md#approving-with-a-passkey).

Only you, as the operator, can start it: a passkey is registered with a
one-time link that `roster passkey <name>` prints, signed with
`ROSTER_SIGN_IN_KEY`. Give the link to that person yourself, never through an
assistant. It works for 15 minutes and registers one passkey.

With Docker Compose:

```sh
docker compose run --rm --no-deps roster passkey alice
```

On Railway the image has no shell to run it in, so run it on your own computer
with the service's settings. In a folder linked to your project
(`railway link`), `railway run` passes the service's settings to the command,
and Docker passes on the ones named. Use your service's name, and the person's
name: with a single `ROSTER_TOKEN` that is `ROSTER_TOKEN_NAME`, or `me` when it
is not set.

```sh
railway run --service <your-roster-service> -- docker run --rm \
  -e ROSTER_TOKENS -e ROSTER_TOKEN -e ROSTER_TOKEN_NAME \
  -e ROSTER_SIGN_IN_KEY -e ROSTER_PUBLIC_URL \
  ghcr.io/myroster-ai/roster passkey me
```

From a checkout, `pnpm --filter @roster/gateway-server start passkey alice`
with the same settings in the environment.

The command reads those settings and nothing else: no database, and nothing
is sent anywhere. The link names the person and the address of your Roster.

**A lost passkey.** `roster passkey alice --reset` prints a link that replaces
the person's passkeys: they create a new one on the page, and only then are
the old ones removed, in the same step. Passkey approval stays on throughout,
so there is no moment in which their token approves changes again. Like an
add link, it works once and for 15 minutes.

**Turning it off.** `roster passkey alice --off` prints a link that shows the
person's passkeys and removes them when you press the button. Their changes
are then approved in the prompt, or with their token, again. Changes that
were already waiting for a passkey still need one; they expire unapproved.

The links are signed with the clock of the computer that makes them, so make
them on one whose clock is set automatically.

**If you turn sign-in off** while someone has a passkey, their changes are
refused rather than sent back to the prompt. Turn their passkey approval off
first (`--off`), while sign-in is still on.

**Browsers.** Passkeys need a current browser. Safari before 16.4 (iOS and
macOS 16.0 to 16.3) leaves out a header the approval page relies on to tell
its own form from another site's, so there the page refuses, and nothing is
changed. The page that takes a token has the same limit.

### Who can reach it

Roster's own protection is the API token. Being reachable from the whole
internet is supported, and it is still worth narrowing where you can: a firewall
rule, your VPN, or an allow-list in the proxy all reduce what a leaked token is
worth.

Sign-in from the Claude apps and ChatGPT needs the opposite: Anthropic's or
OpenAI's servers have to reach Roster. If you narrow access, leave it open to
the ones you use. Both publish the addresses their servers connect from.

## On Railway

[Railway](https://railway.com) runs Roster and its Postgres for you, on an
`https` address of its own, so sign-in from the Claude apps and ChatGPT works
from the start. You need a Railway account; it is billed by Railway, not by
this project.

The quickest way is the template, which sets up everything below for you:
[Deploy on Railway](https://railway.com/deploy/roster-1). The steps are here for
doing it by hand, and to show what the template does.

Set it up once in your Railway project:

1. **Add a Postgres database** (New → Database → PostgreSQL). Keep its default
   name, `Postgres`: the settings below refer to it by that name.
2. **Add Roster** (New → Docker Image) with the image
   `ghcr.io/myroster-ai/roster:latest`.
3. **In Roster's Settings → Deploy**, set:

   | Setting            | Value                                                                  |
   | ------------------ | ---------------------------------------------------------------------- |
   | Pre-deploy command | `/usr/local/bin/node /app/apps/gateway-server/dist/roster.mjs migrate` |
   | Start command      | `/usr/local/bin/node /app/apps/gateway-server/dist/roster.mjs serve`   |
   | Healthcheck path   | `/healthz`                                                             |

   Railway runs both commands without a shell, so they name the program in
   full. The pre-deploy command creates and upgrades the database before every
   start, as `migrate` does in Compose.

4. **In Settings → Networking**, generate a domain, on port `8080`.
5. **In Variables**, add these. `${{…}}` is Railway's own syntax: it fills in
   the database's address and makes a random value for each secret.

   ```sh
   ROSTER_PUBLIC_URL=https://${{RAILWAY_PUBLIC_DOMAIN}}
   ROSTER_TOKEN=rst_<43 random characters: letters, digits, - and _>
   ROSTER_TOKEN_NAME=me
   ROSTER_MASTER_KEY=<openssl rand -base64 32>
   ROSTER_SIGN_IN_KEY=<openssl rand -base64 32, a different one>
   ROSTER_APP_DB_PASSWORD=<openssl rand -hex 32>
   ROSTER_REFRESHER_DB_PASSWORD=<openssl rand -hex 32, a different one>
   ROSTER_MIGRATE_DATABASE_URL=${{Postgres.DATABASE_URL}}
   DATABASE_URL=postgres://roster_app:${{ROSTER_APP_DB_PASSWORD}}@${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}
   ROSTER_REFRESHER_DATABASE_URL=postgres://roster_refresher:${{ROSTER_REFRESHER_DB_PASSWORD}}@${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}
   ```

   In a Railway template, the random values are written as
   `rst_${{secret(43, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")}}`
   for the token, `${{secret(43, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/")}}=`
   for each key and `${{secret(64, "0123456789abcdef")}}` for each password.

6. **Deploy.** When it is up, your token is the value of `ROSTER_TOKEN` in
   Variables, and the address to add to your assistant is the domain from step
   4 followed by `/mcp`. [Clients](clients.md) shows how, for each assistant.

`ROSTER_TOKEN` is a token in plain form, which Roster otherwise never keeps in
its settings: see [API tokens](configuration.md#api-tokens) for why it is
acceptable here. Once Roster runs, you can make tokens for other people with
the `token` command on your own machine and list them in `ROSTER_TOKENS`.

Keep a copy of `ROSTER_MASTER_KEY` outside Railway. Without it, a backup of the
database cannot be read.

## Upgrading

```sh
docker compose pull
docker compose up -d
```

The `migrate` step runs on every `up` and brings the schema up to date before
the new gateway starts. If it fails, the gateway does not start, and
`docker compose logs migrate` says why.

- **Read the [changelog](../CHANGELOG.md) first.** Before 1.0, a new minor
  version can contain breaking changes; they are listed with what to do.
- **Back up before you upgrade.**
- **To upgrade only when you choose,** pin a version in `.env`:
  `ROSTER_IMAGE=ghcr.io/myroster-ai/roster:0.9.0`. Otherwise `pull` fetches the
  latest release.
- **Open sessions end.** Clients have to reconnect after the restart; connected
  accounts are not affected.

New versions are announced on the
[releases page](https://github.com/myroster-ai/roster/releases). To be notified,
watch the repository on GitHub and choose "Releases only".

## Backing up and restoring

There are exactly two things to keep:

| What         | Where it is            | Without it                                             |
| ------------ | ---------------------- | ------------------------------------------------------ |
| The database | the `roster-db` volume | Every account has to be connected again.               |
| `.env`       | next to `compose.yaml` | Same: the master key in it decrypts the stored tokens. |

**Store them in different places.** A database backup alone is useless to
someone who steals it. A database backup with the master key next to it is every
token.

### Back up

```sh
docker compose exec -T postgres pg_dump -U roster_owner --clean --if-exists roster \
  | gzip > roster-$(date +%F).sql.gz
```

This can run while Roster is in use. Keep a copy of `.env` separately, once; it
only changes when you change it.

### Restore

On a new machine, or after losing the volume:

1. Put `compose.yaml` and your saved `.env` in place.
2. Start a fresh install, which creates the database roles the backup refers to:

   ```sh
   docker compose up -d
   ```

3. Stop the gateway, load the backup, and start it again:

   ```sh
   docker compose stop roster
   gunzip -c roster-2026-01-31.sql.gz \
     | docker compose exec -T postgres psql -U roster_owner -d roster \
         --single-transaction -v ON_ERROR_STOP=1
   docker compose up -d
   ```

Ask your assistant to list your accounts to check. Try a restore once before
you need one.

## Using your own Postgres

To use a Postgres you already run, or a managed one, leave out the bundled
database. Roster needs Postgres 15 or 16 (the versions it is tested on), a
database, and two connections to it.

**1. Create a database and an owner** for Roster. The owner must be allowed to
create roles, because the schema creates Roster's two limited roles.

**2. Create the schema.** Run `migrate` as the owner, with a password for each
of the two roles:

```sh
docker run --rm \
  -e ROSTER_MIGRATE_DATABASE_URL='postgres://owner:…@db.example.com:5432/roster' \
  -e ROSTER_APP_DB_PASSWORD="$(openssl rand -hex 32)" \
  -e ROSTER_REFRESHER_DB_PASSWORD="$(openssl rand -hex 32)" \
  ghcr.io/myroster-ai/roster migrate
```

Keep the two passwords; the next step uses them. Run this command again, with
the same passwords, after every upgrade.

**3. Run the gateway** as the limited roles, never as the owner:

```sh
docker run -d --name roster --restart unless-stopped \
  -p 127.0.0.1:8080:8080 \
  --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  -e DATABASE_URL='postgres://roster_app:<app password>@db.example.com:5432/roster' \
  -e ROSTER_REFRESHER_DATABASE_URL='postgres://roster_refresher:<refresher password>@db.example.com:5432/roster' \
  -e ROSTER_MASTER_KEY='…' \
  -e ROSTER_TOKENS='alice:sha256:…' \
  -e ROSTER_PUBLIC_URL='https://roster.example.com' \
  ghcr.io/myroster-ai/roster
```

Check the log for `Postgres RLS ENFORCED for role "roster_app"`.

Notes:

- If your provider requires TLS to the database, add `?sslmode=require` to each
  connection address.
- A connection pooler in transaction mode (PgBouncer and similar) is fine.
- Back up with your provider's own backups. Row-level security applies to the
  owner of Roster's tables too, so `pg_dump` only works as a superuser or a
  role with `BYPASSRLS`.
- The same settings work in Kubernetes or any other container platform: run
  `migrate` as a job before each rollout, and one replica of the gateway.

## Things to know before you rely on it

**Run exactly one copy of the gateway.** Sessions, sign-ins that are in
progress and rate limits are kept in the memory of one process. Two replicas
behind a load balancer will fail in confusing ways. Running more than one is on
the roadmap.

**A restart ends open sessions.** That includes upgrades. Clients reconnect and
carry on; nothing stored is lost.

**Roster needs to reach the providers.** Outbound HTTPS to the apps you connect
(`mcp.linear.app`, `mcp.cloudflare.com`, `mcp.craft.do`, `mcp.notion.com`, `mcp.clickup.com`, `mcp.stacklist.com`,
`gmail.googleapis.com`, `accounts.google.com`, `oauth2.googleapis.com`, `www.googleapis.com`), and to
Google Cloud KMS if you use it. It makes no other outbound connections: there is no telemetry and no
update check.

**Health.** `GET /healthz` answers `{"ok":true,"service":"roster"}` without a
token. The image has a health check built in, which `docker ps` shows.

**Logs** go to standard output: `docker compose logs roster`. Tokens and other
secrets are removed before a line is written. A rejected sign-in is logged as
`auth: rejected token (<reason>)`, without the token. With sign-in from the
Claude apps and ChatGPT on, each sign-in is logged by name, as
`sign-in: alice signed in, returning to claude.ai`.

**The container** runs as an unprivileged user, with a read-only filesystem and
no Linux capabilities. It writes nothing to disk; everything it keeps is in
Postgres.

## Verifying the image

Release images are signed by the release workflow of the Roster repository, with
no long-lived signing key. To check that an image is the one that workflow built
from a given tag, with [cosign](https://docs.sigstore.dev/cosign/system_config/installation/)
3 or later (2.x does not find the signature, which is stored in cosign 3's format):

```sh
cosign verify ghcr.io/myroster-ai/roster:0.9.0 \
  --certificate-identity https://github.com/myroster-ai/roster/.github/workflows/release.yml@refs/tags/v0.9.0 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Replace both version numbers with the one you run. Each
[release](https://github.com/myroster-ai/roster/releases) lists the image digest
and the exact command. Images also carry an SBOM and build provenance.

## A checklist

- [ ] `ROSTER_MASTER_KEY` is saved somewhere other than the server and the
      database backups.
- [ ] `.env` is readable only by you (`chmod 600 .env`) and is not in version
      control.
- [ ] Anything beyond the machine itself goes through HTTPS or a private
      network.
- [ ] Each person has their own token. Nobody shares one.
- [ ] Backups run, and a restore has been tried.
- [ ] The log says `Postgres RLS ENFORCED for role "roster_app"`.
- [ ] The image is pinned to a version, or you are happy to take the latest on
      every `pull`.
- [ ] You watch the repository's releases, so that you hear about security
      fixes.

## Uninstalling

Disconnect your accounts first, by asking the assistant. That makes Roster
revoke its access at each provider, where the provider supports it. Otherwise
the access you granted stays valid at the provider until you remove it there.

Then:

```sh
docker compose down --volumes      # stops Roster and deletes its database
```

and delete the folder. If you created a Google OAuth client for Roster, delete
that too.

# Contributing to Roster

Thank you for looking. Bug reports, fixes, documentation and new connectors are
all welcome.

- **A question, or an idea you want to talk through:**
  [Discussions](https://github.com/myroster-ai/roster/discussions).
- **A bug, or a concrete feature request:**
  [Issues](https://github.com/myroster-ai/roster/issues).
- **A security problem:** not an issue. See [SECURITY.md](SECURITY.md).

For anything larger than a small fix, open an issue or a discussion before you
write the code. It is the cheapest way to find out whether the change fits, and
it saves you from building something we then have to ask you to rework.

Everyone taking part is expected to follow the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Setting up

You need Node.js 22 or newer and [pnpm](https://pnpm.io). Corepack installs the
pnpm version this repository names in `package.json`:

```sh
corepack enable
pnpm install
```

Node 22 and 24 include Corepack. Node 25 and later do not: install it first
with `npm install --global corepack`, or install pnpm itself.

Then check that everything passes before you change anything:

```sh
pnpm run check        # formatting, type check and tests: the first things CI runs
```

Individual steps:

```sh
pnpm run format       # rewrite files with Prettier
pnpm run typecheck
pnpm run test
```

### Tests that need Postgres

Without a database, the tests that exercise Postgres are skipped and everything
else runs. To run them too, start a throwaway Postgres and point the suite at
it:

```sh
docker run --rm -d --name roster-test-db -p 127.0.0.1:55432:5432 \
  -e POSTGRES_PASSWORD=roster -e POSTGRES_DB=roster postgres:16

ROSTER_TEST_DATABASE_URL=postgres://postgres:roster@127.0.0.1:55432/roster \
ROSTER_TEST_ALLOW_CREATE_ROLE=1 \
  pnpm run test

docker stop roster-test-db
```

The suite creates and drops tables and roles. **Only ever point it at a database
you can throw away.** `ROSTER_TEST_ALLOW_CREATE_ROLE=1` is your statement that
this is one. CI always runs these tests, so a pull request is checked against
Postgres whether or not you ran them locally.

### Running the gateway from source

The quickest way is dev mode. It needs no database and no API token, and keeps
connected accounts in memory. Because it trusts a header instead of a token, it
only starts on a developer machine and has to be switched on in the shell:

```sh
ROSTER_ALLOW_DEV_OWNER=1 pnpm --filter @roster/gateway-server dev
```

`apps/gateway-server/.env.example` lists every setting and explains dev mode. In
dev mode the gateway also reads `apps/gateway-server/.env.local`, if you create
one.

To run it the way an install does, with Postgres and API tokens, copy
`.env.example` to `.env.local` in `apps/gateway-server`, fill it in, and use the
commands that load that file:

```sh
cd apps/gateway-server
pnpm exec tsx --env-file=.env.local src/main.ts migrate   # create or update the schema
pnpm run dev:local                                        # start, restarting on changes
```

### The container image

```sh
docker build -t roster:dev .
ROSTER_IMAGE=roster:dev scripts/smoke-test.sh
```

The smoke test starts the whole Compose stack under a throwaway project name,
checks it the way someone installing Roster would use it, and removes it again.
Run it when you touch the `Dockerfile`, `compose.yaml`, startup, configuration
or the schema.

## Making a change

- **One change per pull request.** A fix and an unrelated refactor are two pull
  requests.
- **Add a test that fails without your change.** For a bug, that is the
  reproduction. A change in behaviour with no test is unlikely to be merged.
- **Say why in comments, not what.** The code in this repository explains the
  reasoning behind decisions that are not obvious; please keep that up.
- **Update the docs** in `docs/` and the `.env.example` files when you add or
  change a setting.
- **Add a line to `CHANGELOG.md`** under "Unreleased" for anything a person
  running Roster would notice.

### Never commit real credentials or real people's data

This matters more here than in most projects, because Roster's tests are full
of things shaped like secrets.

- Tokens in tests must be invented, and obviously so. Copy the shape, never the
  characters.
- Email addresses use `example.com`. Hostnames use `example.com`, `.example` or
  `.test`.
- No real workspace, channel, user or account identifiers, even from a test
  account.
- Do not paste logs from a real install into an issue without reading them
  first.

If you commit a real credential by accident, revoke it straight away. Removing
the commit is not enough.

### Adding or changing a connector

A connector forwards calls to a provider's own remote MCP server (Gmail, which
has none that anyone can use, calls the Gmail API through an adapter instead). Its tool list
has to match what that server really exposes, and a guess is how connectors
break.

- Read the provider's real tools with `scripts/introspect-upstream.mjs` and
  build the tool list from its output.
- Give every tool `mutates`: `true` for anything that changes something, so it
  goes through the confirmation step, and `false` only for a tool the provider
  itself labels read-only (`readOnlyHint` in its tool list). Leaving it out does
  not compile: a read runs without approval, on read-only accounts too.
- Save the provider's tool list as `test/fixtures/upstream-tools.json`: tool
  names, argument names, required arguments and `readOnly`, no descriptions.
  `FIXTURE=<path> NAME=<provider>` on `scripts/introspect-upstream.mjs` writes
  it. Refresh it when the provider changes its tools.
  `apps/gateway-server/test/connector-reads.test.ts` checks every bundled
  connector against its fixture: each tool must exist on the provider's server,
  and each read must carry the provider's read-only label. In the connector's
  own test, check the writes' arguments with `mismatchedWriteArguments` from
  `@roster/testkit`.
- A read the provider does not label read-only but that cannot change anything
  (Cloudflare's docs search, or `cloudflare_get`, which Roster builds to send
  one GET) is an exception: name it in the connector with the reason, as
  `READS_CLOUDFLARE_DOES_NOT_LABEL` does, and add the list to `EXCEPTIONS` in
  that test. A connector whose reads are all Roster's own code (Gmail's
  adapter) has no labels to check: add a test that every read sends only GET,
  and name it in that test's `OWN_READS_TEST`.
- If the provider's tokens have a shape Roster's redaction does not already
  catch, declare the pattern in the connector and add a redaction test. Look at
  `packages/connectors/gmail` for an example.
- Say in the pull request how you verified it against the live provider.

## Commit messages and sign-off

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org):
`fix(gateway): …`, `feat(connectors): …`, `docs: …`. Use the body to explain why
the change is needed.

Every commit must be **signed off**. This is the
[Developer Certificate of Origin](https://developercertificate.org) (DCO): a
one-line statement that you wrote the change, or otherwise have the right to
submit it under this project's licence. There is no contributor licence
agreement to sign.

Add the line by committing with `-s`:

```sh
git commit -s -m "fix(gateway): refuse an empty alias"
```

which appends, using the name and email from your git configuration:

```
Signed-off-by: Ada Lovelace <ada@example.com>
```

Use your real name. The email must match the commit's author or committer. A check on every
pull request fails if a commit is missing its sign-off. To fix that:

```sh
git commit --amend -s --no-edit      # the most recent commit
git rebase --signoff main            # every commit on your branch
```

and push again (with `--force-with-lease`, to your own branch).

## Review and release

A maintainer reviews every pull request. CI has to pass: formatting, type
check, tests against Postgres, the container smoke test, static analysis and the
sign-off check.

Releases are cut by maintainers by tagging a commit on `main`. The release
workflow builds, signs and publishes the image; nothing is published by hand.

## Licence

Roster is licensed under the [Apache License 2.0](LICENSE). By contributing you
agree that your contribution is licensed under the same terms, as your sign-off
certifies.

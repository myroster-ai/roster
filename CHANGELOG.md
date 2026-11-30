# Changelog

Everything a person running Roster would notice, newest first.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Before 1.0, a minor version (0.2.0) may contain breaking changes; they are
always listed under "Changed" or "Removed" with what to do about them.

## [Unreleased]

### Added

- `ROSTER_TOKEN`: one API token in plain form, for hosts that deploy from a
  form and cannot run the `token` command first, such as Railway. It signs in
  under `ROSTER_TOKEN_NAME` (default `me`) and can sit next to `ROSTER_TOKENS`.
- Running Roster on Railway, in the deployment guide.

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
  connected accounts. Only hashes of the tokens are kept in the configuration.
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

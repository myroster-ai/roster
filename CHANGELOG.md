# Changelog

Everything a person running Roster would notice, newest first.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Before 1.0, a minor version (0.2.0) may contain breaking changes; they are
always listed under "Changed" or "Removed" with what to do about them.

## [Unreleased]

The first public release.

### Added

- The Roster gateway: one MCP server that holds several accounts per app and
  lets you choose between them by name.
- Connectors for Linear, Slack and Gmail.
- Sign-in with named API tokens, one per person. Each name owns its own
  connected accounts. Only hashes of the tokens are kept in the configuration.
- A confirmation step, shown to the person and not the model, before any call
  that changes something.
- Stored provider tokens are encrypted with a master key held outside the
  database: `ROSTER_MASTER_KEY`, or optionally a Google Cloud KMS key.
- Per-owner row-level security in Postgres, with separate least-privilege
  database roles for the gateway and for token refresh.
- Per-owner and per-account rate limits.
- A single `roster` command: `serve`, `migrate`, `token`, `version`.
- A container image for amd64 and arm64 at `ghcr.io/myroster-ai/roster`, signed,
  with an SBOM and build provenance, and a Docker Compose file that runs Roster
  with its own Postgres.

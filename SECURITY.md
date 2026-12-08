# Security

Roster holds other people's credentials. A report that one of them is reachable
is the most useful message we can receive, and we would rather hear it awkwardly
than not at all.

## Reporting a vulnerability

**Please do not open a public issue, discussion or pull request for a security
problem.**

- **Preferred:** [report it privately on
  GitHub](https://github.com/myroster-ai/roster/security/advisories/new)
  (Security tab → "Report a vulnerability"). It is visible only to the
  maintainers and gives us a place to work on a fix with you before anything is
  public.
- **If you cannot use GitHub:** write to <martina.bicanic@gmail.com> with
  "Roster security" in the subject line. Do not put exploit details or real
  credentials in the first message; we will agree on a channel first.

A useful report says which version or commit you tested, how Roster was
configured, what you did, and what you saw. A proof of concept against your own
install is ideal.

**What to expect:**

|                     |                                  |
| ------------------- | -------------------------------- |
| Acknowledgement     | within 3 working days            |
| Initial assessment  | within 10 working days           |
| Fix or a dated plan | within 90 days of the assessment |

If you have not heard from us inside the acknowledgement window, assume the
message went astray and send it again. Silence is a failure on our side, not a
decision.

We publish a GitHub security advisory for every confirmed vulnerability once a
fixed release is available, and credit you in it unless you would rather we did
not. Please keep the details private until then.

## Supported versions

Roster is pre-1.0. Security fixes go into the **latest release** only; there are
no backports. Upgrading is `docker compose pull && docker compose up -d`.

## What we would especially like to know about

Roster's whole claim is that holding a vault is survivable. These are the places
that claim could be wrong:

- **A token reaching somewhere it should not:** a log line, a tool result, an
  error body, an MCP response, a crash dump. The model must never see one.
- **Signing in without a valid API token,** or as someone else. Each token
  belongs to one named owner; anything that lets one owner act as another is a
  critical finding. That includes the sign-in page for the Claude apps,
  ChatGPT and desktop apps: getting a code or a token out of it without the
  person's API token, having a code sent anywhere but those apps or the
  person's own computer, or a sign-in that outlives the API token it was made
  with.
- **Reading across owners.** Every row is scoped to an owner and enforced by
  Postgres row-level security. A query returning another owner's account is a
  critical finding.
- **Getting a usable credential out of the database alone.** Stored tokens are
  envelope-encrypted, and the key that unwraps them is never in the database: it
  is `ROSTER_MASTER_KEY` in the gateway's environment, or a Google Cloud KMS key
  that never leaves KMS. A path from a database copy to a working token defeats
  the design.
- **Attaching an account to the wrong owner** through the connect flow, the
  OAuth `state`, or a connect ticket.
- **Performing a write without the human confirmation step,** including
  through the approval page: deciding a change without the person's token or
  cookie, deciding someone else's, or a link that runs more than once. For a
  person who has registered a passkey: deciding their change without that
  passkey, by any route, or registering or removing a passkey without a link
  made by the operator.
- **Anything that makes the gateway act on a credential the caller was not
  authorised to use.**
- **A problem in how releases are built:** an image that does not match its
  source, a signature that verifies when it should not, a workflow that can be
  made to publish from a fork or an unreviewed commit.

## Scope

In scope: this repository, the container images published at
`ghcr.io/myroster-ai/roster`, and the project website.

Out of scope:

- Findings against Linear, Cloudflare, Google or any other upstream provider. Please
  report those to them directly.
- Someone else's Roster install. Roster is self-hosted, and there is no service
  run by this project; a problem with a particular deployment belongs to whoever
  operates it. If the cause turns out to be Roster itself, we want to hear it.
- Scanner output with no demonstrated impact, missing headers on the static
  website with no exploit path, and denial of service through volume.

## What Roster does not protect against

Known limits of the current design. They are not vulnerabilities to report, and
you should know them before you deploy:

- **The master key and the database together are everything.** Anyone holding
  both `ROSTER_MASTER_KEY` and a copy of the database can read every stored
  token. Keep them, and their backups, apart. Using Cloud KMS removes the key
  from the server entirely.
- **An API token is a password, and without a passkey it approves writes
  too.** Anyone holding one can use that owner's connected accounts through
  Roster. Unless the owner has registered a passkey, they can also approve that
  owner's writes: the approval page accepts the token, and a client holding it
  can open its own session and answer its own prompt. That includes an
  assistant that can read the token, such as an agent with a shell on a machine
  where the token sits in a configuration file or an environment variable.
  Registering a passkey (`roster passkey <name>`) closes this: from then on
  every change of that person is approved on the approval page with the
  passkey, and the token, a remembered browser and the prompt approve nothing.
  Only hashes are stored in the configuration; the token itself lives wherever
  the person put it. The one exception is `ROSTER_TOKEN`, a single token in
  plain form for hosts that deploy from a form (Railway); there it sits in the
  host's settings next to the master key.
- **What a passkey does not cover.** An account set to `trusted` runs its own
  write tools without asking, with or without a passkey: the person approved
  that once, so review which accounts are trusted when registering one. Reads
  never need approval. And the passkey only stands between the assistant and
  the approval: anyone who can read Roster's own settings (`ROSTER_SIGN_IN_KEY`
  in particular) can make passkey links, and an assistant running on the same
  machine as Roster, with access to its settings, is beyond what any approval
  step can stop.
- **A name carries its passkeys.** A person's accounts and passkeys belong to
  their name in `ROSTER_TOKENS`. Removing someone and later giving their name
  to someone else hands over both. Use a new name instead.
- **A sign-in from the Claude apps or ChatGPT cannot be ended on its own.** Roster keeps
  no record of these sign-ins: the tokens it issues are signed, not stored. One
  lasts 90 days at most, and ends when the person's API token is replaced or
  removed, or when `ROSTER_SIGN_IN_KEY` is replaced. There is no way to end one
  and keep the API token, and a refresh token is not exchanged for a new one
  each time it is used. The feature is off unless that key is set.
- **`ROSTER_SIGN_IN_KEY` signs people in.** With sign-in on, anyone who holds
  that key and the `ROSTER_TOKENS` line (which is not secret) can sign in as any
  person listed, until the key is replaced. Without sign-in, a leaked
  configuration lets nobody in, because it holds only hashes. Keep the key with
  your other secrets.
- **A sign-in link someone sends you can sign their Claude in as you.** Someone
  can start connecting Roster in their own Claude account, copy the sign-in
  page's address, and send it to you. The page is on your real Roster and says
  it returns to claude.ai. If you enter your token, their Claude gets your
  sign-in. Roster cannot tell the two apart; the page and the docs tell people
  to open it only from their own Claude, a moment after asking to connect.
- **The gateway speaks plain HTTP.** It expects a reverse proxy that terminates
  TLS in front of it, and refuses to start with a public address that is not
  `https`. It does not check that your proxy is configured well.
- **One process only.** In-progress sign-ins to providers, the one-minute codes
  of a sign-in from the Claude apps or ChatGPT, and rate limits are held in memory. Running
  more than one replica is not supported yet.
- **Provider discovery checks addresses literally.** When Roster discovers a
  provider's OAuth endpoints it refuses loopback, private, shared,
  link-local (including cloud metadata) and reserved addresses, however they
  are written, IPv4 inside IPv6 included. It does not yet pin DNS resolution,
  so a hostname that resolves to a private address is not caught. Roster only
  does this for the providers built into it.
- **Write confirmation depends on the MCP client.** Roster asks the person, not
  the model, to approve each write, using MCP elicitation, unless the person
  has set that account to `trusted`, which they approve once. A client that cannot
  show that prompt gets a refusal, never a silent write, or, with sign-in on, a
  link to an approval page on this Roster. A client that answers the prompt on
  the person's behalf defeats it, and Roster cannot tell; so does anything that
  holds the person's API token (see above), unless the person has registered a
  passkey, in which case the prompt is never shown to them and the approval
  page asks for the passkey.
- **A remembered browser approves without the token.** The approval page can
  keep a cookie for 30 days so a person need not paste their token each time.
  Anyone using that browser profile can approve that person's pending changes
  until it expires or their token is replaced. A pending change still needs a
  link, which only the person's assistant is given. This does not apply to a
  person with a passkey: their page asks for it every time.

## Verifying a release

Every released image is signed with [Sigstore](https://www.sigstore.dev)
keyless signing by the release workflow in this repository, and carries an SBOM
and build provenance. To check that an image was built here, from the tag it
claims, with cosign 3 or later:

```sh
cosign verify ghcr.io/myroster-ai/roster:0.9.0 \
  --certificate-identity https://github.com/myroster-ai/roster/.github/workflows/release.yml@refs/tags/v0.9.0 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Or with the GitHub CLI:

```sh
gh attestation verify oci://ghcr.io/myroster-ai/roster:0.9.0 --repo myroster-ai/roster
```

Each GitHub Release lists the exact image digest and the command for that
version.

## Safe harbour

If you make a good-faith effort to follow this policy, we will not pursue or
support legal action against you for your research. Test against your own
install. Please do not access, modify or retain data belonging to anyone else;
if you find you can, stop and tell us, and that is the finding.

## Bounty

There is no bug bounty and we cannot offer payment.

/**
 * Credentials for OAuth clients Roster cannot register for itself.
 *
 * Linear, Notion and Atlassian all publish a `registration_endpoint` and issue
 * public clients, so Roster registers itself at runtime and ships no secrets.
 * Slack and Google publish neither: their clients are created by hand in a
 * dashboard and authenticate with a `client_secret`. Those credentials have to
 * come from somewhere, and this is the only place they enter the process.
 *
 * Naming is `ROSTER_OAUTH_<PROVIDER>_CLIENT_ID` / `_CLIENT_SECRET`, e.g.
 * `ROSTER_OAUTH_SLACK_CLIENT_SECRET`. Per-provider rather than one blob, so a
 * mistake affects one connector rather than all of them, and so a secret store
 * can grant them separately.
 *
 * The secret is held in memory and never written to the database. `oauth_clients`
 * does have `enc_client_secret`, and it stays unused here on purpose: a
 * deployment-wide credential already lives in the platform's secret store, and
 * copying it into Postgres would create a second place to steal it from and a
 * second place to rotate. That column becomes useful when clients are
 * PER-USER — the bring-your-own-client route — where configuration cannot
 * reach and the vault genuinely is the right home.
 */

import { registerSecretPattern } from '@roster/redaction';

export interface StaticOAuthClient {
  clientId: string;
  clientSecret: string;
}

export type Env = Record<string, string | undefined>;

/** `linear` -> `ROSTER_OAUTH_LINEAR_`. Non-alphanumerics become underscores. */
export function envPrefixFor(providerId: string): string {
  return `ROSTER_OAUTH_${providerId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_`;
}

function trimmed(env: Env, key: string): string | undefined {
  const v = env[key]?.trim();
  return v && v.length > 0 ? v : undefined;
}

/**
 * Thrown when a connector needs a static client and configuration does not
 * provide one. Raised at STARTUP rather than on first use: a missing credential
 * that only surfaces when a user clicks connect is a broken product with a
 * green deploy.
 */
export class MissingClientCredentialsError extends Error {
  constructor(providerId: string, missing: string[]) {
    super(
      `Connector "${providerId}" declares clientRegistration: 'static', so it needs a ` +
        `hand-registered OAuth client, but ${missing.join(' and ')} ${
          missing.length > 1 ? 'are' : 'is'
        } not set. Create the app in the provider's dashboard and set those variables.`,
    );
    this.name = 'MissingClientCredentialsError';
  }
}

/**
 * Whether this deployment appears to WANT a given static-client connector.
 *
 * True when either variable is present, not both. That asymmetry is the whole
 * point: it separates "this deployment does not use Gmail" from "this
 * deployment uses Gmail and the configuration is wrong", so the first stays
 * silent and the second still fails the boot with the exact variable named.
 *
 * Needed because a static connector cannot simply be registered everywhere.
 * `readStaticClients` refuses to start without credentials — deliberately, since
 * a credential that only fails when a user clicks connect is a broken product
 * with a green deploy — so registering Gmail unconditionally would take down
 * every gateway that only uses Linear, for a connector nobody can reach yet.
 *
 * The gap this leaves is small and worth naming: misspell BOTH variables and the
 * connector is quietly absent rather than loudly broken. No presence check can
 * detect a name it was never told to look for, and the alternative — a separate
 * `ROSTER_ENABLE_*` flag — is one more thing to set correctly and forget.
 */
export function isStaticClientConfigured(env: Env, providerId: string): boolean {
  const prefix = envPrefixFor(providerId);
  return Boolean(trimmed(env, `${prefix}CLIENT_ID`) ?? trimmed(env, `${prefix}CLIENT_SECRET`));
}

/**
 * Read credentials for every provider that needs them.
 *
 * `providerIds` is the list of connectors declaring `static`, so an unused
 * variable is ignored and a missing one is an error — the reverse would let a
 * typo'd `ROSTER_OAUTH_SLAK_CLIENT_ID` sit there looking configured.
 */
export function readStaticClients(env: Env, providerIds: string[]): Map<string, StaticOAuthClient> {
  const clients = new Map<string, StaticOAuthClient>();

  for (const id of providerIds) {
    const prefix = envPrefixFor(id);
    const clientId = trimmed(env, `${prefix}CLIENT_ID`);
    const clientSecret = trimmed(env, `${prefix}CLIENT_SECRET`);

    const missing: string[] = [];
    if (!clientId) missing.push(`${prefix}CLIENT_ID`);
    if (!clientSecret) missing.push(`${prefix}CLIENT_SECRET`);
    if (missing.length > 0) throw new MissingClientCredentialsError(id, missing);

    // Teach redaction this exact string before it can reach a log line. The
    // built-in patterns cover provider TOKENS, not client secrets, and secret
    // formats vary too much to pattern-match reliably — Google's carry a
    // `GOCSPX-` prefix, Slack's are 32 undistinguished hex characters that no
    // safe expression could isolate. Registering the literal sidesteps the
    // guessing entirely: whatever it looks like, it is redacted.
    registerSecretPattern({
      name: `oauth-client-secret:${id}`,
      re: new RegExp(escapeForRegExp(clientSecret as string), 'g'),
    });

    clients.set(id, { clientId: clientId as string, clientSecret: clientSecret as string });
  }

  return clients;
}

/** Escape every RegExp metacharacter so a secret is matched literally. */
function escapeForRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

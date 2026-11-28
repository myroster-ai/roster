#!/usr/bin/env node
/**
 * Checks what a provider ACTUALLY grants, rather than what a connector claims.
 *
 * A live account once died overnight because `tokenLongevity` was a documented
 * guess, believed for two days, and never checked against a live grant. The test suite could not
 * catch it: the fakes never expire and the clock is injected, so only a real
 * token, left alone overnight, showed anything. This script is the cheap version
 * of that overnight wait.
 *
 * It reads two independent sources and reports them side by side, because they
 * can disagree and the disagreement is the finding:
 *
 *   1. The AUTHORIZATION SERVER'S own metadata (RFC 8414), discovered from the
 *      MCP URL. This is the server that issues Roster's tokens. For Linear it is
 *      `mcp.linear.app`, NOT the `api.linear.app` in the public docs — different
 *      issuer, different endpoints. Assuming otherwise is what made the first
 *      revocation attempt answer 401 forever.
 *   2. A live refresh exchange, if you hand it a refresh token: the only way to
 *      learn the real `expires_in` and whether the refresh token rotates.
 *
 * Stores nothing, decrypts nothing, touches no database.
 *
 *   node scripts/verify-token-longevity.mjs
 *
 * The metadata half is free and read-only. The live exchange is NOT: with a
 * rotating provider it SPENDS the refresh token, so it is gated behind an
 * explicit opt-in and should only ever be pointed at a throwaway account.
 *
 *   I_UNDERSTAND_THIS_SPENDS_THE_TOKEN=1 REFRESH_TOKEN=... CLIENT_ID=... \
 *     node scripts/verify-token-longevity.mjs
 *
 * To get those two values from a running Roster (they are envelope-encrypted at
 * rest, so there is no way to read them out of the database by hand), connect an
 * account and take them from the token response as it is issued.
 */

const UPSTREAM = process.env.UPSTREAM_URL ?? 'https://mcp.linear.app/mcp';
const REFRESH_TOKEN = process.env.REFRESH_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;

const HOUR_MS = 3600 * 1000;

function line(label, value) {
  console.log(`  ${label.padEnd(28)} ${value}`);
}

async function getJson(url) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return res.json();
}

async function discover() {
  const origin = new URL(UPSTREAM).origin;

  let issuer = origin;
  try {
    const prm = await getJson(`${origin}/.well-known/oauth-protected-resource`);
    if (prm.authorization_servers?.length) issuer = prm.authorization_servers[0];
  } catch {
    // No protected-resource document: the origin is its own issuer. True of
    // every MCP server seen so far.
  }

  const metadata = await getJson(
    `${new URL(issuer).origin}/.well-known/oauth-authorization-server`,
  );

  console.log(`\nAuthorization server (discovered from ${UPSTREAM})`);
  line('issuer', metadata.issuer);
  line('token_endpoint', metadata.token_endpoint);
  line('revocation_endpoint', metadata.revocation_endpoint ?? '(none advertised)');
  line('grant_types_supported', (metadata.grant_types_supported ?? []).join(', ') || '(unstated)');

  const refreshable = (metadata.grant_types_supported ?? []).includes('refresh_token');
  console.log(
    refreshable
      ? '\n  ✓ Advertises refresh_token — tokens here are refreshable.'
      : '\n  ! Does NOT advertise refresh_token. An expiring token from this ' +
          'server could not be refreshed, only reconnected.',
  );

  return metadata;
}

async function tryRefresh(metadata) {
  if (!REFRESH_TOKEN || !CLIENT_ID) {
    console.log(
      '\nNo live exchange attempted (set REFRESH_TOKEN and CLIENT_ID to measure\n' +
        'the real lifetime and confirm whether refresh tokens rotate).\n',
    );
    return;
  }

  // A refresh is not a read. Where refresh tokens rotate — Linear's do — this
  // CONSUMES the token, and whatever else holds a copy (a running Roster, most
  // likely) is left with one the provider has already invalidated. Running a
  // diagnostic must not be how an account gets broken, so the destructive step
  // is opt-in and the warning comes BEFORE the request rather than in the
  // post-mortem.
  if (process.env.I_UNDERSTAND_THIS_SPENDS_THE_TOKEN !== '1') {
    console.log(`
The live exchange is NOT a read-only check.

  • If this provider rotates refresh tokens, the one you passed is spent the
    moment this runs — single-use. Any copy held elsewhere stops working.
  • Do NOT use a token belonging to an account you rely on. Connect a throwaway
    account and use that.

Everything above came from public metadata and cost nothing.

To measure the real lifetime and confirm rotation, re-run with:

  I_UNDERSTAND_THIS_SPENDS_THE_TOKEN=1 REFRESH_TOKEN=... CLIENT_ID=... \\
    node scripts/verify-token-longevity.mjs
`);
    return;
  }

  console.log(
    `\nSpending the refresh token against ${metadata.token_endpoint} — if this\n` +
      'provider rotates, that token is now single-use and about to be consumed.',
  );

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: REFRESH_TOKEN,
    client_id: CLIENT_ID,
  });

  const res = await fetch(metadata.token_endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(10_000),
  });
  const json = await res.json().catch(() => ({}));

  console.log(`\nLive refresh exchange -> HTTP ${res.status}`);
  if (!res.ok) {
    // Safe to print: an OAuth error body carries error/error_description and
    // never a token.
    line('error', `${json.error ?? '(none)'} ${json.error_description ?? ''}`.trim());
    console.log('\n  ! Refresh failed. If this is invalid_grant, the token was already spent —');
    console.log(
      '    rotation means a refresh token is single-use. Connect again for a fresh one.\n',
    );
    return;
  }

  const seconds = json.expires_in;
  const rotated = typeof json.refresh_token === 'string' && json.refresh_token !== REFRESH_TOKEN;

  // Lengths and booleans only. Never the tokens themselves — this output ends up
  // in terminals, CI logs and screenshots.
  line('expires_in', seconds === undefined ? '(absent!)' : `${seconds}s`);
  if (seconds !== undefined) {
    line('access token lifetime', `${(seconds / 3600).toFixed(2)} hours`);
  }
  line('refresh token returned', json.refresh_token ? 'yes' : 'no');
  line('refresh token rotated', rotated ? 'YES — single-use' : 'no — reusable');

  const declared = rotated ? 'rotating' : json.refresh_token ? 'refresh' : 'non_expiring';
  console.log(`\n  → Connector should declare tokenLongevity: '${declared}'`);

  if (seconds !== undefined && seconds * 1000 < 25 * HOUR_MS) {
    console.log(
      `  → Short-lived (${(seconds / 3600).toFixed(1)}h). Every account needs a working\n` +
        '    refresh path or it dies within a day. This is the Linear case.',
    );
  }
  console.log();
}

const metadata = await discover();
await tryRefresh(metadata);

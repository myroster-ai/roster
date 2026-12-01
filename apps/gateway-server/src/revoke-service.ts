/**
 * Disconnect, for real.
 *
 * `roster_disconnect_account` used to delete Roster's copy of a token and say
 * so in its own result: "not yet revoked at the provider — revoke it there too
 * if that matters." Deleting our copy is housekeeping. The credential kept
 * working at the provider, so anyone holding the ciphertext and the master key
 * still had access to the account the user believed they had disconnected.
 *
 * This revokes at the provider first, then VERIFIES by trying to use the token,
 * and only reports success when the provider both acknowledged the revocation
 * and the token subsequently stopped working. A status code alone is a claim;
 * the follow-up call is evidence.
 */

import {
  revokeToken,
  type ConnectorRegistry,
  type RevocationTarget,
  type RevokeAttempt,
  type UpstreamCaller,
  isIdTokenIdentity,
} from '@roster/connector-sdk';

/**
 * Where to revoke this provider's tokens, and as which client.
 *
 * Supplied by the connect flow, which already performs OAuth discovery and
 * holds the dynamic client registration. Returns null when the provider
 * publishes no `revocation_endpoint`.
 */
export type RevocationTargetResolver = (providerId: string) => Promise<RevocationTarget | null>;

export interface RevocationReport {
  /** False when the connector declares no revocation endpoint. */
  supported: boolean;
  /** True only when the provider acknowledged AND the token then stopped working. */
  revoked: boolean;
  /**
   * Result of using the token after revoking: false = confirmed dead (what we
   * want), true = STILL LIVE, null = not checked.
   */
  stillUsable: boolean | null;
  /** Safe to show a user. Never contains a token or a raw provider body. */
  detail: string;
}

export class RevokeService {
  constructor(
    private readonly registry: ConnectorRegistry,
    private readonly upstream: UpstreamCaller,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly resolveTarget?: RevocationTargetResolver,
  ) {}

  /**
   * Discovery first, connector-declared URL only as a fallback.
   *
   * The authorization server that ISSUED a token is the only one that can
   * revoke it, and reaching a provider through its MCP server often means a
   * different issuer than the provider's headline OAuth app. Preferring a
   * hardcoded URL over the server's own metadata is what made the first
   * implementation post to a server that had never seen the token.
   */
  private async targetFor(provider: string): Promise<RevocationTarget | null> {
    const discovered = await this.resolveTarget?.(provider).catch(() => null);
    if (discovered) return discovered;
    const def = this.registry.get(provider);
    return def.revoke ? { url: def.revoke.url, extraFields: def.revoke.extraFields } : null;
  }

  async revoke(
    provider: string,
    tokens: { accessToken: string | null; refreshToken: string | null },
  ): Promise<RevocationReport> {
    // An account can outlive its connector: one that was removed from Roster,
    // or one whose OAuth variables are no longer set. Disconnecting it must
    // still work, so say plainly that this server cannot revoke, and let the
    // caller delete its copy, instead of throwing on the registry lookup.
    if (!this.registry.ids().includes(provider)) {
      return {
        supported: false,
        revoked: false,
        stillUsable: null,
        detail:
          `No "${provider}" connector is enabled on this Roster, so it cannot revoke the ` +
          `token. Roster deleted its copy; remove Roster's access in ${provider} directly.`,
      };
    }
    const def = this.registry.get(provider);
    const target = await this.targetFor(provider);
    if (!target) {
      return {
        supported: false,
        revoked: false,
        stillUsable: null,
        detail:
          `No revocation endpoint is available for ${def.displayName}, so Roster ` +
          `cannot revoke this token. Revoke it in ${def.displayName} directly.`,
      };
    }
    if (!tokens.accessToken && !tokens.refreshToken) {
      return {
        supported: true,
        revoked: false,
        stillUsable: null,
        detail: 'No stored token to revoke (already cleared).',
      };
    }

    const attempts: RevokeAttempt[] = [];
    // Refresh token first: under RFC 7009 revoking it SHOULD invalidate the
    // access tokens issued from it, so doing it the other way round can leave
    // the grant alive.
    if (tokens.refreshToken) {
      attempts.push(
        await revokeToken(target, tokens.refreshToken, 'refresh_token', this.fetchImpl),
      );
    }
    if (tokens.accessToken) {
      attempts.push(await revokeToken(target, tokens.accessToken, 'access_token', this.fetchImpl));
    }

    const acknowledged = attempts.every((a) => a.ok);
    const stillUsable = tokens.accessToken
      ? await this.isStillUsable(provider, tokens.accessToken)
      : null;

    return {
      supported: true,
      revoked: acknowledged && stillUsable !== true,
      stillUsable,
      detail: this.describe(attempts, acknowledged, stillUsable, {
        name: def.displayName,
        accessExpiresAt: tokens.accessToken ? jwtExpiry(tokens.accessToken) : null,
      }),
    };
  }

  /**
   * Try to use the token after revoking it.
   *
   * Any failure means the token is dead, which is the outcome we want — so this
   * returns false on error, and true ONLY when the call genuinely succeeded.
   * The identity call is the cheapest read a connector declares; a connector
   * without one simply goes unverified rather than blocking the disconnect.
   *
   * A connector that identifies accounts from an ID TOKEN has no such call to
   * make — Google's Gmail MCP exposes no "who am I" tool at all — so it also
   * goes unverified. Returning null says "not checked", which the caller reports
   * as such; claiming a revocation we did not confirm is the one outcome worth
   * avoiding here, since `revoke.ts` documents a provider answering 200 while
   * leaving the token live.
   */
  private async isStillUsable(provider: string, accessToken: string): Promise<boolean | null> {
    const def = this.registry.get(provider);
    if (!def.identity || isIdTokenIdentity(def.identity)) return null;
    try {
      const res = await this.upstream.call({
        connectorId: def.id,
        tool: def.identity.tool,
        args: def.identity.args ?? {},
        upstream: def.upstream,
        accessToken,
      });
      return res.isError !== true;
    } catch {
      return false;
    }
  }

  private describe(
    attempts: RevokeAttempt[],
    acknowledged: boolean,
    stillUsable: boolean | null,
    ctx: { name: string; accessExpiresAt: number | null },
  ): string {
    // A provider can kill the grant and still be unable to recall an access
    // token it already issued: a signed JWT is checked by its signature, not
    // looked up, so it works until it expires. Seen live with Craft (one-hour
    // JWTs): the refresh token was revoked (a refresh then failed with
    // invalid_grant), the access token's revocation was refused, and the access
    // token kept working. Telling the user to go and revoke it by hand sends
    // them looking for something that is not there.
    //
    // A 200 is a claim, not evidence (see revoke.ts), so this is said only when
    // the provider ACCEPTED the refresh token's revocation, REFUSED the access
    // token's (a provider that accepted both and ignored them is the case the
    // warning below exists for), and the access token expires within a day.
    // Anything longer-lived keeps the warning.
    const refresh = attempts.find((a) => a.tokenType === 'refresh_token');
    const access = attempts.find((a) => a.tokenType === 'access_token');
    const now = Date.now();
    const expires = ctx.accessExpiresAt;
    if (
      stillUsable === true &&
      refresh?.ok === true &&
      access !== undefined &&
      !access.ok &&
      expires !== null &&
      expires > now &&
      expires - now <= SHORT_LIVED_MS
    ) {
      const minutes = Math.max(1, Math.ceil((expires - now) / 60_000));
      const at = new Date(expires).toISOString().slice(0, 16).replace('T', ' ');
      return (
        `Partly revoked (refresh_token: HTTP ${refresh.status ?? 'no response'}, ` +
        `access_token: HTTP ${access.status ?? 'no response'}). ${ctx.name} accepted the ` +
        `revocation of the refresh token, so this access should not be renewable, but it ` +
        `does not revoke the access token, which still works until ${at} UTC (in ${minutes} ` +
        `minute${minutes === 1 ? '' : 's'}), when it expires. Roster has deleted its copy of ` +
        `both. To cut it off sooner, remove Roster's access in ${ctx.name}'s settings.`
      );
    }
    if (stillUsable === true) {
      // Include the status codes. The first live run of this branch reported
      // only "still works", which is the alarm without the diagnosis — and the
      // status is the one fact that distinguishes "we sent a bad request" from
      // "the provider accepted it and did nothing".
      const statuses = attempts.map((a) => `${a.tokenType}: HTTP ${a.status ?? 'no response'}`);
      return (
        `WARNING: the token STILL WORKS at the provider after the revocation call ` +
        `(${statuses.join(', ')}). Roster has deleted its copy, so revoke it in the ` +
        `provider's settings directly.`
      );
    }
    if (acknowledged) {
      return stillUsable === false
        ? 'Revoked at the provider and confirmed no longer usable.'
        : 'Revoked at the provider (not independently verified).';
    }
    const why = attempts
      .filter((a) => !a.ok)
      .map((a) => `${a.tokenType}: ${a.detail}`)
      .join(' ');
    return (
      `Roster deleted its copy, but the provider did not confirm revocation. ${why} ` +
      `If this token was a personal API key rather than an OAuth token, revoke it in the provider's settings.`
    );
  }
}

/** How soon an unrevocable access token must expire to be reported as partly revoked. */
const SHORT_LIVED_MS = 24 * 60 * 60 * 1000;

/**
 * When a JWT access token expires, in epoch milliseconds, or null when the
 * token is not a JWT or carries no `exp`. Read only, never verified: it is used
 * to say when a token Roster no longer holds stops working, not to trust it.
 */
function jwtExpiry(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const exp = (
      JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown }
    ).exp;
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

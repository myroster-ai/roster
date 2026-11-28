/**
 * Provider-side token revocation (RFC 7009).
 *
 * Until this landed, "disconnect" meant Roster forgot a token that stayed live
 * at the provider — anyone holding the ciphertext and the master key still had
 * a working credential. Deleting our copy is housekeeping; revoking is the part
 * that removes access.
 *
 * Both halves of the request were established against the live provider, after
 * the first attempt failed silently:
 *
 *  - The endpoint comes from the authorization server's OWN metadata
 *    (`revocation_endpoint`, RFC 8414), not from a URL written into a connector.
 *    Roster reaches Linear through `mcp.linear.app`, whose OAuth issuer is
 *    `https://mcp.linear.app` — a different authorization server from Linear's
 *    main OAuth app. Posting to the documented `api.linear.app/oauth/revoke`
 *    asked a server that never issued the token to revoke it, and it answered
 *    401 every time.
 *  - `client_id` is REQUIRED. Roster is a dynamically-registered public client,
 *    and RFC 7009 §2.1 has the client authenticate when revoking. Without it the
 *    provider returned 200 and left the token working — the worst combination,
 *    because the status code alone reads as success.
 *
 * Verified 2026-08-04 against a live token: `POST https://mcp.linear.app/token`
 * with `token` + `client_id` returned 200, after which the token was 401 at the
 * resource. Any change here should be re-verified the same way, because a
 * revocation that quietly does nothing looks exactly like one that works.
 */

export type TokenType = 'access_token' | 'refresh_token';

/** Where to revoke, and as whom. */
export interface RevocationTarget {
  /** Usually the discovered `revocation_endpoint`. */
  url: string;
  /** The registered client the token was issued to. Required by most providers. */
  clientId?: string;
  /**
   * Client secret, for providers whose client is confidential (Slack, Google).
   * RFC 7009 §2.1 has a confidential client authenticate when revoking; sending
   * only the id would be refused, or — as the missing `client_id` already
   * showed — accepted with nothing revoked.
   */
  clientSecret?: string;
  /** Extra form fields a provider requires. Never a client secret. */
  extraFields?: Record<string, string>;
}

export interface RevokeAttempt {
  tokenType: TokenType;
  /** True only on an explicit provider acknowledgement. */
  ok: boolean;
  status: number | null;
  /** Safe to show a user. Never contains the token or a raw provider body. */
  detail: string;
}

const TIMEOUT_MS = 10_000;

/**
 * Revoke one token. Never throws: a failed revocation must not prevent Roster
 * from deleting its own copy, or a provider outage would leave the credential
 * both live AND stored.
 */
export async function revokeToken(
  target: RevocationTarget,
  token: string,
  tokenType: TokenType,
  fetchImpl: typeof fetch = fetch,
): Promise<RevokeAttempt> {
  const body = new URLSearchParams({ token, token_type_hint: tokenType });
  if (target.clientId) body.set('client_id', target.clientId);
  if (target.clientSecret) body.set('client_secret', target.clientSecret);
  for (const [k, v] of Object.entries(target.extraFields ?? {})) body.set(k, v);

  try {
    const res = await fetchImpl(target.url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      // A revocation endpoint that redirects is not one to follow with a live
      // credential in the body.
      redirect: 'manual',
    });
    if (res.status === 200) {
      return { tokenType, ok: true, status: 200, detail: 'Provider confirmed revocation.' };
    }
    // 400 usually means "already revoked", which would be fine — but it also
    // covers a malformed request, and the two are indistinguishable from here.
    // Reporting the ambiguity is safer than assuming the benign reading.
    return {
      tokenType,
      ok: false,
      status: res.status,
      detail: `Provider did not confirm revocation (HTTP ${res.status}).`,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.name : 'unknown error';
    return { tokenType, ok: false, status: null, detail: `Revocation call failed (${reason}).` };
  }
}

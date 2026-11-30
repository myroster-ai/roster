/**
 * The authentication seam. Resolves WHICH Roster user is calling, so every
 * downstream operation is scoped to that owner.
 *
 * There are exactly TWO ways of deciding who is calling, and they are mutually
 * exclusive by construction (see auth-config.ts, which picks one and refuses if
 * both are configured):
 *
 *   TokenOwnerResolver — checks an API token (token-auth.ts)
 *   DevOwnerResolver   — trusts an `x-roster-owner` header, local only
 *
 * SignInOwnerResolver (sign-in.ts) is the first of these with one addition, not
 * a third way: it also accepts the short-lived token Roster issues to a person
 * who proved they hold an API token on the sign-in page. Who they are is still
 * decided by that API token and by nothing else.
 *
 * The exclusivity is the point. A single resolver that tried a token FIRST and
 * fell back to the header would let a caller choose which mechanism applied to
 * them by choosing which header to send — and on a reachable URL, a header
 * anyone can set is not authentication, it is a suggestion box. Neither class
 * can reach the other's mechanism, so there is no fallback left to get wrong.
 *
 * Another way of signing in (OIDC, for instance) is a third implementation of
 * `OwnerResolver`, chosen in auth-config.ts under the same rule: one per
 * process.
 */

export type OwnerResolverKind = 'token' | 'sign-in' | 'dev';

/**
 * RFC 6750 §3 challenge parameters for the `WWW-Authenticate` header.
 *
 * Carried on the error rather than assembled at the throw site, so the HTTP
 * layer owns header construction — and its escaping — in one place.
 */
export interface AuthChallenge {
  /** Omitted when no credentials were presented at all — RFC 6750 §3.1. */
  error?: 'invalid_token' | 'invalid_request' | 'insufficient_scope';
  /**
   * Human-readable hint. MUST be safe to place in a quoted HTTP header value:
   * only text this codebase authored ever reaches here, never a token, an
   * upstream error body, or anything else the caller influenced.
   */
  description?: string;
}

export class UnauthenticatedError extends Error {
  constructor(
    message: string,
    readonly challenge: AuthChallenge = {},
  ) {
    super(message);
    this.name = 'UnauthenticatedError';
  }
}

export interface OwnerResolver {
  /**
   * Which mechanism this resolver is. On the interface rather than only on the
   * classes so a caller — a test, a startup log — can assert WHICH one a given
   * configuration produced. "It built a resolver" is not the interesting fact;
   * "it built the token one" is.
   */
  readonly kind: OwnerResolverKind;
  resolve(headers: Record<string, string | undefined>): Promise<string>;
  /**
   * The person an owner id belongs to, for pages a human reads: the name their
   * token was issued under. Undefined when there is no such name (dev mode).
   * Not a credential and not a secret.
   */
  nameFor?(ownerId: string): string | undefined;
}

/** The `Bearer <token>` credential, or null when the header is absent or another scheme. */
export function bearerTokenFrom(headers: Record<string, string | undefined>): string | null {
  const auth = headers['authorization'];
  if (!auth) return null;
  // RFC 7235 §2.1: the scheme is case-insensitive, and real clients do send
  // "bearer". A case-sensitive prefix check would silently treat a lowercase
  // scheme as "no credentials presented".
  const match = /^Bearer[ \t]+(.+)$/i.exec(auth.trim());
  const token = match?.[1]?.trim();
  return token ? token : null;
}

export interface DevOwnerResolverOptions {
  /**
   * Only honor the x-roster-owner header when explicitly enabled.
   *
   * Kept even though auth-config only constructs this class in dev mode: tests
   * and embedders construct it directly, and a resolver whose safety depended
   * entirely on its one caller would be a poor seam.
   */
  allowDevOwner: boolean;
  /**
   * Owner assumed in dev when no `x-roster-owner` header arrives. Without it, a
   * client that forgets the header authenticates as nobody and every seeded
   * alias reads as "account not found" — a confusing failure with a boring
   * cause. Only consulted when `allowDevOwner` is true.
   */
  defaultOwner?: string;
}

/**
 * LOCAL ONLY. Takes the caller's word for who they are.
 *
 * Note what is NOT here: any handling of `Authorization`. A dev resolver that
 * also inspected tokens would let a caller on a misconfigured deployment pick
 * whichever of the two paths was weaker. This one has only the weak path, so a
 * deployment that reaches it is unambiguously misconfigured — and auth-config
 * refuses to build it anywhere that looks reachable from outside.
 */
export class DevOwnerResolver implements OwnerResolver {
  readonly kind: OwnerResolverKind = 'dev';

  constructor(private readonly opts: DevOwnerResolverOptions) {}

  async resolve(headers: Record<string, string | undefined>): Promise<string> {
    if (this.opts.allowDevOwner) {
      const dev = headers['x-roster-owner'];
      if (dev) return dev;
      if (this.opts.defaultOwner) return this.opts.defaultOwner;
    }
    throw new UnauthenticatedError('Missing or invalid Roster credentials', {
      error: 'invalid_request',
      description: 'No owner supplied',
    });
  }
}

/**
 * Build a `WWW-Authenticate` value for a 401 (RFC 6750 §3).
 *
 * `resourceMetadataUrl` is given only when browser sign-in is on. It is where
 * an app with no credentials learns how to send its user to sign in (RFC 9728
 * §5.1), and an app that needs it reads it from a 401 and from nowhere else.
 */
export function wwwAuthenticate(challenge: AuthChallenge, resourceMetadataUrl?: string): string {
  const params = [`realm="${quoted('roster')}"`];
  if (challenge.error) params.push(`error="${quoted(challenge.error)}"`);
  if (challenge.description) params.push(`error_description="${quoted(challenge.description)}"`);
  if (resourceMetadataUrl) params.push(`resource_metadata="${quoted(resourceMetadataUrl)}"`);
  return `Bearer ${params.join(', ')}`;
}

/**
 * Make a value safe inside an HTTP quoted-string.
 *
 * Drops CR, LF and NUL outright — a header value cannot contain them at all,
 * and merely escaping them still leaves a response-splitting risk with a
 * lenient client — then backslash-escapes the two characters RFC 9110 §5.6.4
 * requires. Everything reaching here is supposed to be an authored constant;
 * header construction is precisely where "supposed to be" stops being enough.
 */
function quoted(value: string): string {
  return value.replace(/[\r\n\0]/g, ' ').replace(/(["\\])/g, '\\$1');
}

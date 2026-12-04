/**
 * Reading and writing the few cookies Roster's own pages use.
 *
 * Every one is HttpOnly and SameSite=Lax, and Secure whenever this Roster is
 * served over https. Lax, not Strict: a provider's consent page sends the
 * browser back to the connect callback with a top-level GET from another
 * site, and the cookie has to come along.
 */

import type { Request } from 'express';

/** The value of a cookie the request carries, if it carries it. */
export function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return undefined;
}

export interface CookieOptions {
  path: string;
  /** Lifetime in seconds. 0 removes the cookie. */
  maxAgeSec: number;
  secure: boolean;
}

/** A `Set-Cookie` header value. */
export function cookieHeader(name: string, value: string, opts: CookieOptions): string {
  return (
    `${name}=${value}; Path=${opts.path}; Max-Age=${opts.maxAgeSec}; HttpOnly; SameSite=Lax` +
    (opts.secure ? '; Secure' : '')
  );
}

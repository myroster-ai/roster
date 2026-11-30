/**
 * The Roster version this process is.
 *
 * A release build replaces `__ROSTER_VERSION__` with the release number (see
 * build.mjs). Run from source, nothing replaces it and the fallback applies, so
 * a development checkout never claims to be a release.
 */

declare const __ROSTER_VERSION__: string | undefined;

export const VERSION: string =
  typeof __ROSTER_VERSION__ === 'string' && __ROSTER_VERSION__ !== ''
    ? __ROSTER_VERSION__
    : '0.0.0-dev';

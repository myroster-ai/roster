/**
 * One Cloudflare API request, as the script Cloudflare's `execute` tool runs.
 *
 * Cloudflare's MCP server offers a single `execute` that runs a script against
 * the whole API. Forwarded as it is, a person would be asked to approve a
 * script they see the first line of (the approval prompt has about four rows),
 * and every read would need approving too. So the connector offers two narrow
 * tools, a GET and a change, and this module builds the script for them: one
 * `cloudflare.request(...)` call, nothing else.
 *
 * Two properties carry the safety of that, and the tests hold both:
 *
 *  1. NOTHING A MODEL SENDS BECOMES CODE. Every value is checked, then written
 *     into the script as one JSON text inside one string literal, which the
 *     script parses. A string literal has no way to call, close or escape
 *     anything, so a path or body full of quotes, backticks or `${...}` stays
 *     data, and it arrives exactly as approved.
 *  2. THE METHOD IS FIXED BY THE TOOL. The GET tool cannot send anything but a
 *     GET, which is why it needs no approval; only the change tool takes a
 *     method, and it takes no GET.
 */

/** Methods that change something. A GET goes through the read tool. */
export const CHANGE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type ChangeMethod = (typeof CHANGE_METHODS)[number];

/**
 * Written in a path, replaced with the account being acted on.
 *
 * Cloudflare's API paths name the account (`/accounts/{account_id}/...`), and
 * the API search returns them in exactly this form. Accepting it as written
 * saves the model a lookup, and the account it stands for is the one
 * `account_id` names, or the only one the connection can reach.
 */
export const ACCOUNT_PLACEHOLDER = '{account_id}';

const MAX_PATH_CHARS = 2048;
const MAX_QUERY_ENTRIES = 50;
const MAX_BODY_CHARS = 100_000;

/**
 * An API path: a slash, then URL path characters (RFC 3986 `pchar` and `/`).
 * No `?` or `#` (the query has its own argument), no whitespace, no backslash,
 * and so no way to name another host.
 */
const PATH_SHAPE = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/;
/** `.` or `..` as a whole segment. */
const DOT_SEGMENT = /(^|\/)\.{1,2}(\/|$)/;
/** Cloudflare account ids are 32 hex characters. */
const ACCOUNT_ID_SHAPE = /^[0-9a-f]{32}$/;
/** Query parameter names in Cloudflare's API, `page`, `per_page`, `match`, `name.contains`… */
const QUERY_NAME_SHAPE = /^[A-Za-z0-9_.[\]-]{1,64}$/;

export class CloudflareRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudflareRequestError';
  }
}

/** What the upstream `execute` tool receives. */
export interface ExecuteArgs {
  code: string;
  account_id?: string;
  [key: string]: unknown;
}

/** Arguments of `cloudflare_get`. */
export function buildGet(args: Record<string, unknown>): ExecuteArgs {
  refuseUnknown(args, ['path', 'query', 'account_id']);
  return build('GET', args);
}

/** Arguments of `cloudflare_change`. */
export function buildChange(args: Record<string, unknown>): ExecuteArgs {
  refuseUnknown(args, ['method', 'path', 'query', 'body', 'account_id']);
  const method = args.method;
  if (typeof method !== 'string' || !(CHANGE_METHODS as readonly string[]).includes(method)) {
    throw new CloudflareRequestError(
      `"method" must be one of ${CHANGE_METHODS.join(', ')}. Use cloudflare_get to read.`,
    );
  }
  return build(method as ChangeMethod, args);
}

function build(method: 'GET' | ChangeMethod, args: Record<string, unknown>): ExecuteArgs {
  const path = checkPath(args.path);
  const query = checkQuery(args.query);
  const accountId = checkAccountId(args.account_id);

  const options: Record<string, unknown> = { method, path };
  if (query) options.query = query;
  if (method !== 'GET' && args.body !== undefined) options.body = checkBody(args.body);

  // One string literal, parsed as JSON, then at most one string operation on a
  // value already in it. Parsed rather than written as an object literal: in an
  // object literal a `"__proto__"` key sets the prototype instead of a field, so
  // a body the person approved with that key would be sent without it.
  // `accountId` is the execute tool's own constant: `account_id` when given,
  // otherwise the connection's only account (and an error when there are more).
  const parsed = `JSON.parse(${JSON.stringify(JSON.stringify(options))})`;
  const code = path.includes(ACCOUNT_PLACEHOLDER)
    ? `async () => { const options = ${parsed}; ` +
      `options.path = options.path.split(${JSON.stringify(ACCOUNT_PLACEHOLDER)}).join(accountId); ` +
      `return cloudflare.request(options); }`
    : `async () => cloudflare.request(${parsed})`;

  return accountId ? { code, account_id: accountId } : { code };
}

function refuseUnknown(args: Record<string, unknown>, known: readonly string[]): void {
  const unknown = Object.keys(args).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    throw new CloudflareRequestError(
      `Unknown argument${unknown.length > 1 ? 's' : ''}: ${unknown.slice(0, 5).join(', ')}. ` +
        `This tool takes ${known.join(', ')}.`,
    );
  }
}

function checkPath(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new CloudflareRequestError(
      '"path" is required, e.g. "/accounts/{account_id}/workers/scripts".',
    );
  }
  if (value.length > MAX_PATH_CHARS) {
    throw new CloudflareRequestError(`"path" is longer than ${MAX_PATH_CHARS} characters.`);
  }
  // The placeholder is the one place braces may appear. A URL parser reads
  // `%2e` as `.`, so `/%2e%2e/` climbs out as surely as `/../` does.
  const plain = value.split(ACCOUNT_PLACEHOLDER).join('x');
  const dots = plain.replace(/%2e/gi, '.');
  if (!PATH_SHAPE.test(plain) || DOT_SEGMENT.test(dots) || plain.startsWith('//')) {
    throw new CloudflareRequestError(
      '"path" must be an API path such as "/zones/<zone id>/dns_records": it starts with "/", ' +
        'has no "?" or "#" (put parameters in "query"), and no "." or ".." segments.',
    );
  }
  return value;
}

function checkQuery(value: unknown): Record<string, string | number | boolean> | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new CloudflareRequestError('"query" must be an object of parameter names and values.');
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_QUERY_ENTRIES) {
    throw new CloudflareRequestError(`"query" has more than ${MAX_QUERY_ENTRIES} parameters.`);
  }
  for (const [name, v] of entries) {
    if (!QUERY_NAME_SHAPE.test(name)) {
      throw new CloudflareRequestError(`Query parameter name "${name.slice(0, 64)}" is not valid.`);
    }
    if (typeof v !== 'string' && typeof v !== 'boolean' && !Number.isFinite(v)) {
      throw new CloudflareRequestError(
        `Query parameter "${name}" must be a string, a number or true/false.`,
      );
    }
  }
  // `fromEntries` defines every key as a field. Assigning one by one would make
  // a parameter named `__proto__` set the prototype and vanish from the request.
  return entries.length > 0
    ? (Object.fromEntries(entries) as Record<string, string | number | boolean>)
    : undefined;
}

function checkAccountId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !ACCOUNT_ID_SHAPE.test(value)) {
    throw new CloudflareRequestError(
      '"account_id" must be a Cloudflare account id: 32 hex characters. ' +
        'GET /accounts lists the ones this connection can reach.',
    );
  }
  return value;
}

function checkBody(value: unknown): unknown {
  // Round-tripped so that what is sent is exactly what JSON can say: no
  // functions, no undefined, no class instances pretending to be data.
  const text = JSON.stringify(value);
  if (text === undefined) {
    throw new CloudflareRequestError('"body" must be JSON: an object, an array, a string…');
  }
  if (text.length > MAX_BODY_CHARS) {
    throw new CloudflareRequestError(`"body" is larger than ${MAX_BODY_CHARS} characters.`);
  }
  return JSON.parse(text) as unknown;
}

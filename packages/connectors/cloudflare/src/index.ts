/**
 * Cloudflare connector, through Cloudflare's official API MCP server.
 *
 * The server (`https://mcp.cloudflare.com/mcp`) reaches the whole Cloudflare
 * API with two tools: `search`, which runs a script against the API's OpenAPI
 * description, and `execute`, which runs a script against the API itself. The
 * second is the problem for an approval gate: one tool both reads and deletes,
 * and a person cannot approve a script they only see the first line of.
 *
 * So `execute` is not offered as it is. Two narrow tools take its place, and
 * the script is built from their arguments (see request.ts):
 *
 *   cloudflare_get     a GET. Reads only, so it is not approved.
 *   cloudflare_change  POST, PUT, PATCH or DELETE. Approved, and the prompt
 *                      shows the method and the path.
 *
 * `roster_call` cannot reach `execute` directly either: it would put the same
 * unapprovable script in front of the person, so the router refuses a raw call
 * to any upstream tool a connector only offers reshaped. The cost is what one
 * JSON request cannot do, such as a Worker upload.
 *
 * Signing in needs no setup: the server registers clients itself (RFC 7591),
 * as Linear's does, so there is no Cloudflare app to create. Several Cloudflare
 * logins are several Roster accounts, each under its own alias; one login that
 * belongs to several Cloudflare accounts picks one per call with `account_id`.
 */

import { defineConnector, type ConnectorToolSpec } from '@roster/connector-sdk';
import { ACCOUNT_PLACEHOLDER, CHANGE_METHODS, buildChange, buildGet } from './request';

export { CloudflareRequestError, buildChange, buildGet } from './request';

const pathProp = {
  type: 'string',
  description:
    `API path, e.g. "/zones" or "/accounts/${ACCOUNT_PLACEHOLDER}/workers/scripts". ` +
    `${ACCOUNT_PLACEHOLDER} is replaced with the account acted on. ` +
    'Find paths with cloudflare_search_api.',
};
const queryProp = {
  type: 'object',
  description: 'Query parameters, e.g. {"per_page": 50, "name": "example.com"}.',
  additionalProperties: { type: ['string', 'number', 'boolean'] },
};
const accountIdProp = {
  type: 'string',
  description:
    'Cloudflare account id (32 hex characters). Needed when this login can reach more than ' +
    'one account; GET /accounts lists them.',
};

/**
 * The reads Cloudflare does not label read-only, and why each cannot change
 * anything. Every other read that forwards a provider's tool carries that
 * provider's read-only label; these three are the deliberate exceptions.
 * apps/gateway-server/test/connector-reads.test.ts fails if a read outside
 * this list lacks Cloudflare's label, or if Cloudflare starts labelling one of
 * these read-only (then it no longer needs to be here).
 */
export const READS_CLOUDFLARE_DOES_NOT_LABEL: Readonly<Record<string, string>> = {
  cloudflare_get:
    "Built by Roster on Cloudflare's `execute`: buildGet only ever sends one GET request, " +
    'and its tests show it.',
  cloudflare_search_api:
    "Cloudflare's `search` runs the script over a copy of the API description (`spec`), " +
    'with no account and no API access. Cloudflare labels it not destructive.',
  cloudflare_search_docs:
    "Cloudflare's `docs` searches the documentation. Cloudflare labels it not destructive.",
};

const tools: ConnectorToolSpec[] = [
  {
    name: 'cloudflare_get',
    upstreamName: 'execute',
    description:
      'Read from the Cloudflare API with one GET request: accounts, zones, DNS records, ' +
      'Workers, KV, R2, D1 and the rest. Returns the API response.',
    inputSchema: {
      type: 'object',
      properties: { path: pathProp, query: queryProp, account_id: accountIdProp },
      required: ['path'],
      additionalProperties: false,
    },
    upstreamArgs: buildGet,
    mutates: false,
  },
  {
    name: 'cloudflare_change',
    upstreamName: 'execute',
    description:
      'Change something through the Cloudflare API with one POST, PUT, PATCH or DELETE ' +
      'request. The person is asked to approve the method, path and body first.',
    mutates: true,
    // DELETE is one of the methods it sends.
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', enum: [...CHANGE_METHODS] },
        path: pathProp,
        query: queryProp,
        body: { description: 'JSON request body, as the endpoint describes it.' },
        account_id: accountIdProp,
      },
      required: ['method', 'path'],
      additionalProperties: false,
    },
    upstreamArgs: buildChange,
  },
  {
    // Runs a script against the API DESCRIPTION, never the API: it can read
    // the OpenAPI document and nothing else, so it needs no approval.
    name: 'cloudflare_search_api',
    upstreamName: 'search',
    description:
      'Find Cloudflare API endpoints. `code` is a JavaScript async arrow function that ' +
      'searches `spec.paths` (the OpenAPI description, $refs resolved) and returns what it ' +
      'finds, e.g. the paths tagged "workers" with their summaries.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'async () => { ...search spec.paths... }' },
      },
      required: ['code'],
    },
    mutates: false,
  },
  {
    name: 'cloudflare_search_docs',
    upstreamName: 'docs',
    description: 'Search the Cloudflare documentation.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'What to look for.' } },
      required: ['query'],
    },
    mutates: false,
  },
];

export const cloudflareConnector = defineConnector({
  id: 'cloudflare',
  displayName: 'Cloudflare',
  authProviderId: 'cloudflare',
  upstream: { kind: 'http', url: 'https://mcp.cloudflare.com/mcp' },
  // No static `revoke`: the server's metadata names its revocation endpoint,
  // and discovery wins over anything written here (see RevokeSpec).
  //
  // ROTATING: each refresh returns a new refresh token, seen on a live grant
  // (the stored one changed on the first refresh, an hour after connecting).
  // Declarative only; the refresher works from the expiry each grant returns.
  tokenLongevity: 'rotating',
  /**
   * Access and refresh tokens alike, as read off two live grants (by
   * character class only), 82 characters:
   *
   *   <user, 32 hex>:<grant, 16 base64url>:<secret, 32 base64url>
   *
   * That is the token format of Cloudflare's OAuth provider library, which the
   * server runs.
   *
   * The end is a lookahead, not `\b`: the secret may end in `-` or `_`, and
   * `\b` between `-` and a quote does not hold, so the match would fail and
   * the token pass through whole.
   */
  secretPatterns: [
    {
      name: 'cloudflare-mcp-oauth',
      re: /\b[0-9a-f]{32}:[A-Za-z0-9_-]{16,}:[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g,
    },
  ],
  identity: {
    tool: 'whoami',
    extract: (result: unknown) => {
      const who = result as { id?: unknown; email?: unknown };
      // `user:<id>` or `account:<id>`. Cloudflare documents it as stable across
      // refresh, reconnection and permission changes, which is what an account
      // key has to be. The email is a label: two logins never share an id.
      if (typeof who?.id !== 'string' || who.id.length === 0) {
        throw new Error('Cloudflare whoami returned no id');
      }
      return {
        providerAccountId: who.id,
        accountEmail: typeof who.email === 'string' ? who.email : null,
      };
    },
  },
  tools,
});

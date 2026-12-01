/**
 * Craft connector. Craft's official remote MCP server (`mcp.craft.do/my/mcp`)
 * takes an injected bearer token, so this is the Linear pattern: a pure HTTP
 * upstream, with Roster registering itself by dynamic client registration and
 * PKCE. No app of your own, no settings.
 *
 * One connection covers one Craft SPACE: Craft's sign-in asks which space to
 * connect, and the token is bound to it (its audience names the space). Craft's
 * own docs tell you to add one connector per space. That is the gap Roster
 * fills: several spaces, each under its own name, through one connection.
 *
 * Craft's surface is a command language rather than many tools. Two tools carry
 * it: `craft_read` and `craft_write`, each taking one `command` string such as
 * `search --include roadmap` or `documents create --title "Notes"`. `--help`
 * lists the commands. Because a write is a single readable command, the approval
 * prompt shows exactly what will change, the way `cloudflare_change` shows a
 * method and path.
 *
 * Verified live 2026-12-01 against a real space (`initialize`, `tools/list`,
 * `connection info`, `--help` for both tools, one token refresh):
 *  - four upstream tools: `craft_read` (read-only), `craft_write`,
 *    `craft_write_and_show` and `blocks_revert` (both destructive). The last two
 *    serve Craft's own UI widgets (a rendered preview, undo/redo) and are left
 *    out. `roster_call` still reaches them, always behind approval.
 *  - `connection info` returns the space's id and name.
 *  - tokens: see `tokenLongevity` and `secretPatterns` below.
 *
 * Revocation comes from discovery: Craft's authorization server advertises
 * `revocation_endpoint: https://mcp.craft.do/my/auth/revoke`.
 */

import { defineConnector } from '@roster/connector-sdk';

const command = (description: string) => ({
  type: 'object',
  properties: { command: { type: 'string', description } },
  required: ['command'],
});

export const craftConnector = defineConnector({
  id: 'craft',
  displayName: 'Craft',
  authProviderId: 'craft',
  upstream: { kind: 'http', url: 'https://mcp.craft.do/my/mcp' },
  /**
   * Access tokens last one hour (`expires_in: 3600`, and `exp - iat` in the
   * JWT). Each refresh returns a NEW refresh token. Observed 2026-12-01: the
   * previous refresh token was still accepted once afterwards, so Craft allows
   * some reuse, but Roster keeps the newest one regardless.
   */
  tokenLongevity: 'rotating',
  /**
   * Two shapes, read off live tokens by character class only (never logged):
   *
   *   access  : an ES256 JWT, `eyJ…` in three base64url segments (56/423/86
   *             characters). Roster's built-in `jwt` pattern masks it, and the
   *             conformance test checks that against this shape. Declaring it
   *             again here would match every access token twice.
   *   refresh : 180 characters of [A-Za-z0-9], no prefix and no separators,
   *             the same length across two refreshes.
   *
   * The refresh pattern is anchored on both sides so that it only matches a
   * whole run of 160 to 200 such characters. Ordinary text, ids and UUIDs never
   * form a run that long; a longer run (a base64 blob without padding) is left
   * alone rather than half-masked.
   */
  secretPatterns: [
    { name: 'craft-refresh', re: /(?<![A-Za-z0-9])[A-Za-z0-9]{160,200}(?![A-Za-z0-9])/g },
  ],
  identity: {
    tool: 'craft_read',
    args: { command: 'connection info' },
    extract: (result: unknown) => {
      const space = (result as { space?: { id?: unknown; name?: unknown } } | null)?.space;
      if (typeof space?.id !== 'string' || space.id.length === 0) {
        throw new Error('Craft connection info returned no space id');
      }
      return {
        // The SPACE is the account: one connection is bound to one space, and
        // connecting the same space twice under two names is the duplicate to
        // refuse. Craft does not report the signed-in user here.
        providerAccountId: space.id,
        accountEmail: null,
        label: typeof space.name === 'string' ? space.name : undefined,
      };
    },
  },
  tools: [
    {
      name: 'craft_read',
      upstreamName: 'craft_read',
      description:
        'Read and search a Craft space with one command, e.g. "search --include roadmap", ' +
        '"documents list", "blocks get <id>", "tasks list --scope active". Run "--help", or ' +
        '"<command> --help", to see every command and its flags. Several commands can be ' +
        'joined with semicolons.',
      inputSchema: command('The read command to run, e.g. "search --include roadmap".'),
    },
    {
      name: 'craft_write',
      upstreamName: 'craft_write',
      description:
        'Change a Craft space with one command, e.g. ' +
        '"documents create --title \\"Notes\\"", "tasks add --markdown \\"Call Sam\\"", ' +
        '"comments add …". Run "--help", or "<command> --help", to see every command. ' +
        'The command is shown for approval before it runs.',
      mutates: true,
      inputSchema: command('The write command to run, e.g. \'tasks add --markdown "Call Sam"\'.'),
    },
  ],
});

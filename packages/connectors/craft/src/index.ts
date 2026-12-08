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
 * lists the commands. A write is one readable command, so the approval prompt
 * shows what will change, the way `cloudflare_change` shows a method and path.
 * See `oneCommandWhenLong` for the one case where it could not.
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

/**
 * The longest command the client's approval prompt shows whole.
 *
 * The prompt shows each argument on one line, `command: ` and all, and cuts the
 * middle out of anything over 120 characters (write-gate.ts). 120 minus the
 * 9 characters of `command: ` leaves 111.
 */
const PROMPT_SHOWS_WHOLE = 111;

/**
 * Refuse a write that chains commands and is too long to show whole.
 *
 * Craft runs several commands joined with `;` in one call. A short chain is
 * shown in full; a long one loses its middle in the prompt, and the middle can
 * hold a whole command, a delete among harmless ones. Such a chain is refused
 * before anything is asked or sent, and the assistant is told to send one
 * command per call. Any `;` counts, quoted or not: reading Craft's quoting
 * differently from Craft would reopen the gap. A long command without `;` is
 * one command, whose verb and target open the line the prompt shows.
 *
 * As `upstreamArgs`, this also covers `roster_call` naming `craft_write`.
 */
function oneCommandWhenLong(args: Record<string, unknown>): Record<string, unknown> {
  const raw = typeof args.command === 'string' ? args.command : '';
  // Measured as the prompt shows it: whitespace and control runs as one space.
  const shown = raw.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  if (shown.length > PROMPT_SHOWS_WHOLE && raw.includes(';')) {
    throw new Error(
      `This craft_write command joins several commands with ";" and is too long for the ` +
        `approval prompt to show in full. Send one command per craft_write call. If ";" is ` +
        `part of the text being written, shorten the command or write the text in two steps.`,
    );
  }
  return args;
}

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
   * A bare run of 180 letters and digits cannot be told from data: a signed
   * link, a hex digest or a base64 blob in some other app's answer has the
   * same shape, and redaction runs over every tool result, not only logs. So
   * the refresh pattern matches only where the token is labelled as one: a
   * `refresh_token` key in JSON (escaped or not) or a form body. That is how a
   * refresh token appears in what Roster handles; it is never sent to Craft's
   * MCP server, and the access token Roster injects is stripped from results
   * by exact match before redaction.
   *
   * The whitespace around `:` or `=` is bounded: with `\s*` inside the
   * lookbehind, a long run of spaces in any tool result was rescanned at every
   * position, about 6 seconds per 100 KB of spaces, blocking the gateway.
   */
  secretPatterns: [
    {
      name: 'craft-refresh',
      re: /(?<=refresh_token\\?["']?[ \t]{0,8}[:=][ \t]{0,8}\\?["']?)[A-Za-z0-9]{160,200}(?![A-Za-z0-9])/g,
    },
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
      mutates: false,
    },
    {
      name: 'craft_write',
      upstreamName: 'craft_write',
      description:
        'Change a Craft space with one command, e.g. ' +
        '"documents create --title \\"Notes\\"", "tasks add --markdown \\"Call Sam\\"", ' +
        '"comments add …". Run "--help", or "<command> --help", to see every command. ' +
        'The command is shown for approval before it runs. One command per call: a long ' +
        'command containing ";" is refused.',
      mutates: true,
      // Any Craft command, deleting ones included.
      destructive: true,
      upstreamArgs: oneCommandWhenLong,
      inputSchema: command('The write command to run, e.g. \'tasks add --markdown "Call Sam"\'.'),
    },
  ],
});

/**
 * `roster token <name>` — create an API token for one person.
 *
 *     pnpm --filter @roster/gateway-server token alice     (from a checkout)
 *     docker compose run --rm roster token alice            (with Docker)
 *
 * Prints two things: the token, which goes to that person and is shown exactly
 * once, and the entry to add to `ROSTER_TOKENS`, which holds only its hash.
 *
 * Nothing is written anywhere and nothing is sent anywhere. The gateway does
 * not need to be running, and this command reads no configuration: it cannot
 * tell you whether a name is already in use, because it deliberately never
 * looks. Roster keeps no copy of the token, so a lost one is replaced, not
 * recovered — run this again and swap the entry.
 */

import { formatTokenEntry, generateToken, isValidTokenName } from './token-auth.js';

export interface TokenCliResult {
  exitCode: number;
  /** Lines for stdout. On success this includes the token. */
  stdout: string[];
  /** Lines for stderr. Never includes a token. */
  stderr: string[];
}

const USAGE = [
  'Usage: roster token <name>',
  '',
  '  <name>  who the token is for: 1-64 characters, lowercase letters, digits,',
  '          dot, dash and underscore, starting with a letter or digit.',
  '',
  'Example: roster token alice',
];

export function runTokenCli(args: readonly string[]): TokenCliResult {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    return { exitCode: 0, stdout: USAGE, stderr: [] };
  }
  if (args.length !== 1) {
    return { exitCode: 2, stdout: [], stderr: USAGE };
  }

  const name = args[0] as string;
  if (!isValidTokenName(name)) {
    return {
      exitCode: 2,
      stdout: [],
      stderr: [`"${name}" is not a valid token name.`, '', ...USAGE],
    };
  }

  const token = generateToken();
  return {
    exitCode: 0,
    stderr: [],
    stdout: [
      `Token for "${name}". It is shown once and stored nowhere — copy it now:`,
      '',
      `  ${token}`,
      '',
      'Add this entry to ROSTER_TOKENS (separate entries with commas), then restart Roster:',
      '',
      `  ${formatTokenEntry(name, token)}`,
      '',
      `To rotate the token later, run this again and replace the "${name}" entry.`,
      'To revoke it, remove the entry. Connected accounts are kept either way.',
    ],
  };
}

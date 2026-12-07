/**
 * `roster passkey <name>` — a link that registers a passkey for one person;
 * `roster passkey <name> --reset` — a link that removes their passkeys.
 *
 * A person with a passkey approves every change with it, on the approval page
 * (see passkeys.ts). Only whoever runs Roster can make these links: they are
 * signed with ROSTER_SIGN_IN_KEY, which an assistant using Roster never has.
 * That is the point. An assistant that can read the person's API token must
 * not be able to register a passkey of its own, or remove theirs.
 *
 * Reads three settings and nothing else: ROSTER_TOKENS (or ROSTER_TOKEN), to
 * know the name; ROSTER_SIGN_IN_KEY; and ROSTER_PUBLIC_URL. No database, so it
 * runs wherever those can be supplied, the server itself not included: the
 * image has no shell to run it in. See docs/deployment.md.
 */

import { readSignInSettings, readTokenEntries } from './auth-config.js';
import type { Env } from './deps.js';
import { makeOperatorLink, type LinkKind } from './passkeys.js';

export interface PasskeyCliResult {
  exitCode: number;
  /** Lines for stdout. On success this includes the link. */
  stdout: string[];
  /** Lines for stderr. Never includes a link. */
  stderr: string[];
}

const USAGE = [
  'Usage: roster passkey <name> [--reset]',
  '',
  '  <name>    the person, as named in ROSTER_TOKENS.',
  '  --reset   a link that removes their passkeys instead, for a lost one.',
  '',
  'Prints a link that works for fifteen minutes. Give it to that person',
  'yourself, never through an assistant.',
  '',
  'Reads ROSTER_TOKENS, ROSTER_SIGN_IN_KEY and ROSTER_PUBLIC_URL.',
];

function fail(...lines: string[]): PasskeyCliResult {
  return { exitCode: 1, stdout: [], stderr: lines };
}

export async function runPasskeyCli(
  args: readonly string[],
  env: Env,
  now?: () => number,
): Promise<PasskeyCliResult> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    return { exitCode: 0, stdout: USAGE, stderr: [] };
  }
  const reset = args.includes('--reset');
  const names = args.filter((arg) => arg !== '--reset');
  if (names.length !== 1 || names[0]?.startsWith('-') || args.length > 2) {
    return { exitCode: 2, stdout: [], stderr: USAGE };
  }
  const name = names[0] as string;

  let entries;
  let settings;
  try {
    entries = readTokenEntries(env);
    settings = readSignInSettings(env);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
  if (!entries) {
    return fail(
      'Neither ROSTER_TOKENS nor ROSTER_TOKEN is set. A passkey belongs to a person named there.',
    );
  }
  const entry = entries.find((candidate) => candidate.name === name);
  if (!entry) {
    return fail(
      `No one is named "${name}" in ROSTER_TOKENS (or ROSTER_TOKEN_NAME). ` +
        `Known: ${entries.map((e) => e.name).join(', ')}.`,
    );
  }
  if (!settings) {
    return fail(
      'Passkeys need the approval page, which comes with sign-in. Set ROSTER_SIGN_IN_KEY ' +
        'and ROSTER_PUBLIC_URL as the server has them.',
    );
  }

  const kind: LinkKind = reset ? 'reset' : 'add';
  const { url, expiresInMinutes } = await makeOperatorLink(kind, {
    signInKey: settings.key,
    publicOrigin: settings.issuer,
    entry,
    now,
  });
  const what = reset ? `remove the passkeys of "${name}"` : `register a passkey for "${name}"`;
  return {
    exitCode: 0,
    stdout: [
      `Open this link to ${what}. It works for ${expiresInMinutes} minutes:`,
      '',
      url,
      '',
      'Give it to that person yourself. Never paste it into an assistant: whoever',
      reset
        ? 'opens it can turn off their passkey approval.'
        : 'opens it first can register a passkey that approves their changes.',
    ],
    stderr: [],
  };
}

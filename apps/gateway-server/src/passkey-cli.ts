/**
 * `roster passkey <name>`          a link that registers a passkey for one person
 * `roster passkey <name> --reset`  a link that replaces their passkeys (a lost one)
 * `roster passkey <name> --off`    a link that removes them all, ending passkey approval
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
  'Usage: roster passkey <name> [--reset | --off]',
  '',
  '  <name>    the person, as named in ROSTER_TOKENS.',
  '  --reset   a link that replaces their passkeys with a new one, for a lost',
  '            passkey. Passkey approval stays on throughout.',
  '  --off     a link that removes their passkeys and turns passkey approval',
  '            off, so their token and the prompt approve changes again.',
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
  const flags = args.filter((arg) => arg.startsWith('-'));
  const names = args.filter((arg) => !arg.startsWith('-'));
  const kind: LinkKind | undefined =
    flags.length === 0
      ? 'add'
      : flags.length === 1 && flags[0] === '--reset'
        ? 'replace'
        : flags.length === 1 && flags[0] === '--off'
          ? 'off'
          : undefined;
  if (!kind || names.length !== 1) {
    return { exitCode: 2, stdout: [], stderr: USAGE };
  }
  const name = names[0] as string;

  let entries;
  let settings;
  try {
    entries = readTokenEntries(env);
    settings = readSignInSettings(env);
  } catch (err) {
    // Written for a server that will not start; this command starts nothing.
    const message = err instanceof Error ? err.message : String(err);
    return fail(message.replace(/\s*Refusing to start\.$/, ''));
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

  const { url, expiresInMinutes } = await makeOperatorLink(kind, {
    signInKey: settings.key,
    publicOrigin: settings.issuer,
    entry,
    now,
  });
  const what = {
    add: `register a passkey for "${name}"`,
    replace: `replace the passkeys of "${name}" with a new one`,
    off: `turn passkey approval off for "${name}"`,
  }[kind];
  return {
    exitCode: 0,
    stdout: [
      `Open this link to ${what}. It works for ${expiresInMinutes} minutes:`,
      '',
      url,
      '',
      'Give it to that person yourself. Never paste it into an assistant: whoever',
      kind === 'off'
        ? 'opens it can turn off their passkey approval.'
        : 'opens it first can register a passkey that approves their changes.',
    ],
    stderr: [],
  };
}

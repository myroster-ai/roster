/**
 * The `roster` command: one entry point, a few commands.
 *
 *     roster                 start the gateway
 *     roster migrate         create or update the database schema
 *     roster token alice     create an API token for one person
 *     roster passkey alice   a link that registers a passkey for one person
 *     roster stdio           list tools over stdin/stdout, for a directory
 *
 * From a checkout the same thing is `pnpm --filter @roster/gateway-server start`
 * (and `... migrate`, `... token alice`). In the container image it is the
 * entrypoint, so the command is whatever follows the image name.
 *
 * Each command's module is imported only when that command runs. `token` must
 * work on a machine with no database and no configuration at all, so it should
 * not pay for, or fail on, anything the gateway needs.
 */

import { redactSecrets } from '@roster/redaction';
import type { PasskeyCliResult } from './passkey-cli.js';
import { SCHEMA_DIR } from './paths.js';
import { runTokenCli } from './token-cli.js';
import { VERSION } from './version.js';

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** What each long-running or database-touching command does. Injected in tests. */
export interface CliCommands {
  serve: () => Promise<void>;
  migrate: (log: (line: string) => void, fail: (line: string) => void) => Promise<number>;
  /** MCP over stdin/stdout. Like `serve`, it stays running. */
  stdio: () => Promise<void>;
  /** A link that registers a person's passkey, or with --reset replaces them, or with --off removes them. */
  passkey: (args: readonly string[]) => Promise<PasskeyCliResult>;
}

const USAGE = [
  'Usage: roster [command]',
  '',
  '  serve           Start the gateway. This is the default.',
  '  migrate         Create or update the database schema. Run it as the database',
  '                  owner, before the first start and after every upgrade.',
  '  token <name>    Create an API token for one person.',
  '  passkey <name>  Print a link that registers a passkey for one person, so',
  '                  they approve changes with it. --reset replaces their',
  '                  passkeys (a lost one); --off removes them.',
  '  stdio           List every tool over stdin/stdout, for a directory',
  '                  inspecting Roster. No database and no secrets; every tool',
  '                  call is refused. Not a way to use Roster.',
  '  version         Print the version.',
  '  help            Show this message.',
  '',
  'Configuration comes from the environment. See .env.example for every setting.',
];

const realCommands: CliCommands = {
  serve: async () => {
    const { startServer } = await import('./http.js');
    await startServer();
  },
  migrate: async (log, fail) => {
    const { runMigrate } = await import('./migrate-cli.js');
    return runMigrate({ env: process.env, schemaDir: SCHEMA_DIR, log, fail });
  },
  // Imported only when the command runs, same as serve: the HTTP stack, the
  // database driver and the vault stay out of a process that is only listing tools.
  stdio: async () => {
    const { startStdio } = await import('./stdio.js');
    await startStdio();
  },
  passkey: async (args) => {
    const { runPasskeyCli } = await import('./passkey-cli.js');
    return runPasskeyCli(args, process.env);
  },
};

const realIo: CliIo = {
  /* eslint-disable no-console */
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  /* eslint-enable no-console */
};

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Run one command.
 *
 * Resolves to an exit code, or to `null` when the process should keep running
 * (the gateway is serving). Never rejects: a failure is reported on `err`,
 * redacted, and becomes exit code 1. An unhandled rejection would print a raw
 * stack instead, bypassing the redaction every other line goes through.
 */
export async function runCli(
  argv: readonly string[],
  io: CliIo = realIo,
  commands: CliCommands = realCommands,
): Promise<number | null> {
  const [command = 'serve', ...rest] = argv;

  switch (command) {
    case 'serve': {
      if (rest.length > 0) return usageError(io, `"serve" takes no arguments.`);
      try {
        await commands.serve();
        return null;
      } catch (err) {
        io.err(redactSecrets(`Roster gateway failed to start: ${describe(err)}`));
        return 1;
      }
    }

    case 'migrate': {
      if (rest.length > 0) return usageError(io, `"migrate" takes no arguments.`);
      try {
        return await commands.migrate(
          (line) => io.out(redactSecrets(line)),
          (line) => io.err(redactSecrets(line)),
        );
      } catch (err) {
        io.err(redactSecrets(`Roster migrate failed: ${describe(err)}`));
        return 1;
      }
    }

    case 'stdio': {
      if (rest.length > 0) return usageError(io, `"stdio" takes no arguments.`);
      try {
        await commands.stdio();
        return null;
      } catch (err) {
        io.err(redactSecrets(`Roster stdio failed to start: ${describe(err)}`));
        return 1;
      }
    }

    case 'token': {
      const result = runTokenCli(rest);
      // Written as-is, NOT through redaction: this is the one place a token is
      // meant to be read by a person.
      for (const line of result.stdout) io.out(line);
      for (const line of result.stderr) io.err(line);
      return result.exitCode;
    }

    case 'passkey': {
      let result: PasskeyCliResult;
      try {
        result = await commands.passkey(rest);
      } catch (err) {
        io.err(redactSecrets(`Roster passkey failed: ${describe(err)}`));
        return 1;
      }
      // The link is written as-is, like a token: it is meant to be read by a
      // person. Errors still go through redaction.
      for (const line of result.stdout) io.out(line);
      for (const line of result.stderr) io.err(redactSecrets(line));
      return result.exitCode;
    }

    case 'version':
    case '--version':
    case '-v':
      io.out(VERSION);
      return 0;

    case 'help':
    case '--help':
    case '-h':
      for (const line of USAGE) io.out(line);
      return 0;

    default:
      return usageError(io, `Unknown command "${command}".`);
  }
}

function usageError(io: CliIo, message: string): number {
  io.err(message);
  io.err('');
  for (const line of USAGE) io.err(line);
  return 2;
}

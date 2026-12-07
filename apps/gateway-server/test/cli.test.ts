/**
 * The `roster` command.
 *
 * Two things are worth pinning here. The dispatch itself, because the container
 * image has exactly one entrypoint and a wrong default would start a server
 * where someone asked for a token. And the failure path, because a failure that
 * escaped as an unhandled rejection would print a raw error, skipping the
 * redaction every other line of output goes through.
 */

import { describe, expect, it } from 'vitest';
import { runCli, type CliCommands } from '../src/cli';
import { VERSION } from '../src/version';

function harness(overrides: Partial<CliCommands> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: string[] = [];
  const commands: CliCommands = {
    serve: async () => {
      calls.push('serve');
    },
    migrate: async () => {
      calls.push('migrate');
      return 0;
    },
    stdio: async () => {
      calls.push('stdio');
    },
    passkey: async (args) => {
      calls.push(`passkey ${args.join(' ')}`);
      return {
        exitCode: 0,
        stdout: ['https://roster.example.com/passkeys/add?e=eyJ.link'],
        stderr: [],
      };
    },
    ...overrides,
  };
  const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
  return { out, err, calls, run: (argv: string[]) => runCli(argv, io, commands) };
}

describe('which command runs', () => {
  it('starts the gateway when no command is given', async () => {
    const h = harness();
    expect(await h.run([])).toBeNull();
    expect(h.calls).toEqual(['serve']);
  });

  it('starts the gateway for "serve", and keeps the process running', async () => {
    const h = harness();
    // null, not 0: an exit code here would stop the server it just started.
    expect(await h.run(['serve'])).toBeNull();
    expect(h.calls).toEqual(['serve']);
  });

  it('lists tools for "stdio" without starting the gateway, and keeps running', async () => {
    const h = harness();
    // null, same as serve: an exit code would stop the process a directory just attached to.
    expect(await h.run(['stdio'])).toBeNull();
    expect(h.calls).toEqual(['stdio']);
  });

  it('runs the schema step for "migrate" and returns its exit code', async () => {
    const h = harness({ migrate: async () => 2 });
    expect(await h.run(['migrate'])).toBe(2);
  });

  it('creates a token without starting anything else', async () => {
    const h = harness();
    expect(await h.run(['token', 'alice'])).toBe(0);
    expect(h.calls).toEqual([]);
    expect(h.out.some((l) => l.trim().startsWith('rst_'))).toBe(true);
  });

  it('prints the token unredacted, since a person has to read it', async () => {
    const h = harness();
    await h.run(['token', 'alice']);
    expect(h.out.join('\n')).not.toContain('[REDACTED]');
  });

  it.each(['version', '--version', '-v'])('prints the version for %s', async (flag) => {
    const h = harness();
    expect(await h.run([flag])).toBe(0);
    expect(h.out).toEqual([VERSION]);
  });

  it.each(['help', '--help', '-h'])('prints usage on stdout for %s', async (flag) => {
    const h = harness();
    expect(await h.run([flag])).toBe(0);
    expect(h.out.join('\n')).toMatch(/Usage: roster/);
    expect(h.out.join('\n')).toMatch(/\bstdio\b/);
    expect(h.err).toEqual([]);
  });

  it('refuses an unknown command instead of starting the gateway', async () => {
    // The dangerous reading of a typo is "no command, so serve".
    const h = harness();
    expect(await h.run(['migrat'])).toBe(2);
    expect(h.calls).toEqual([]);
    expect(h.err.join('\n')).toMatch(/Unknown command "migrat"/);
  });

  it.each(['serve', 'migrate', 'stdio'])('refuses stray arguments to %s', async (command) => {
    const h = harness();
    expect(await h.run([command, 'now'])).toBe(2);
    expect(h.calls).toEqual([]);
  });
});

describe('a failure', () => {
  const DB_URL = 'postgres://roster_app:s3cr3t-Pa55word@db.internal:5432/roster';

  it('from the gateway becomes exit code 1 with a message, not a rejection', async () => {
    const h = harness({
      serve: async () => {
        throw new Error('No authentication is configured');
      },
    });
    expect(await h.run(['serve'])).toBe(1);
    expect(h.err.join('\n')).toMatch(
      /Roster gateway failed to start: No authentication is configured/,
    );
  });

  it('from the schema step becomes exit code 1 with a message', async () => {
    const h = harness({
      migrate: async () => {
        throw new Error('permission denied for schema public');
      },
    });
    expect(await h.run(['migrate'])).toBe(1);
    expect(h.err.join('\n')).toMatch(/Roster migrate failed: permission denied/);
  });

  it('from stdio becomes exit code 1 with a message, and does not start the gateway', async () => {
    const h = harness({
      stdio: async () => {
        throw new Error('could not open stdin');
      },
    });
    expect(await h.run(['stdio'])).toBe(1);
    expect(h.calls).toEqual([]);
    expect(h.err.join('\n')).toMatch(/Roster stdio failed to start: could not open stdin/);
  });

  it.each(['serve', 'migrate', 'stdio'] as const)(
    'from %s never prints a database password',
    async (command) => {
      const h = harness({
        [command]: async () => {
          throw new Error(`could not connect to ${DB_URL}`);
        },
      });
      await h.run([command]);
      const everything = [...h.out, ...h.err].join('\n');
      expect(everything).not.toContain('s3cr3t-Pa55word');
      expect(everything).toContain('db.internal');
    },
  );

  it('redacts progress lines from the schema step too', async () => {
    const h = harness({
      migrate: async (log, fail) => {
        log(`connected to ${DB_URL}`);
        fail(`gave up on ${DB_URL}`);
        return 2;
      },
    });
    await h.run(['migrate']);
    expect([...h.out, ...h.err].join('\n')).not.toContain('s3cr3t-Pa55word');
  });
});

describe('roster passkey', () => {
  it('runs with its arguments, and prints the link as it is, not redacted', async () => {
    const h = harness();
    expect(await h.run(['passkey', 'alice', '--reset'])).toBe(0);
    expect(h.calls).toEqual(['passkey alice --reset']);
    expect(h.out).toEqual(['https://roster.example.com/passkeys/add?e=eyJ.link']);
  });

  it('reports a failure, redacted, as exit code 1', async () => {
    const h = harness({
      passkey: async () => {
        throw new Error('boom rst_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG');
      },
    });
    expect(await h.run(['passkey', 'alice'])).toBe(1);
    expect(h.err.join('\n')).toContain('Roster passkey failed');
    expect(h.err.join('\n')).not.toContain('rst_abcdefghij');
  });
});

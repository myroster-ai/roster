/**
 * The token command.
 *
 * What matters is the pair it prints: the token a person is handed must be the
 * one the printed entry accepts. A command that printed a mismatched pair would
 * look fine and lock out everybody it was run for.
 */

import { describe, expect, it } from 'vitest';
import { runTokenCli } from '../src/token-cli';
import { TokenOwnerResolver, ownerIdForName, parseTokenEntries } from '../src/token-auth';

function printedToken(lines: string[]): string {
  const line = lines.find((l) => l.trim().startsWith('rst_'));
  if (!line) throw new Error('no token was printed');
  return line.trim();
}

function printedEntry(lines: string[]): string {
  const line = lines.find((l) => l.includes(':sha256:'));
  if (!line) throw new Error('no ROSTER_TOKENS entry was printed');
  return line.trim();
}

describe('token <name>', () => {
  it('prints a token and an entry that accept each other', async () => {
    const result = runTokenCli(['alice']);
    expect(result.exitCode).toBe(0);

    const resolver = new TokenOwnerResolver({
      entries: parseTokenEntries(printedEntry(result.stdout)),
    });
    const owner = await resolver.resolve({
      authorization: `Bearer ${printedToken(result.stdout)}`,
    });
    expect(owner).toBe(ownerIdForName('alice'));
  });

  it('prints an entry that does not contain the token', () => {
    const result = runTokenCli(['alice']);
    const token = printedToken(result.stdout);
    expect(printedEntry(result.stdout)).not.toContain(token);
    expect(printedEntry(result.stdout)).not.toContain(token.slice(4));
  });

  it('makes a different token every time', () => {
    const first = printedToken(runTokenCli(['alice']).stdout);
    const second = printedToken(runTokenCli(['alice']).stdout);
    expect(first).not.toBe(second);
  });

  it('writes nothing to stderr on success', () => {
    expect(runTokenCli(['alice']).stderr).toEqual([]);
  });

  it.each([['Alice'], ['al ice'], ['-alice'], ['alice:admin'], ['']])(
    'refuses the name %j and prints no token',
    (name) => {
      const result = runTokenCli([name]);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toEqual([]);
      expect(result.stderr.join('\n')).toContain('Usage: roster token <name>');
    },
  );

  it('refuses a missing name', () => {
    const result = runTokenCli([]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual([]);
  });

  it('refuses extra arguments rather than guessing which one is the name', () => {
    const result = runTokenCli(['alice', 'bob']);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual([]);
  });

  it('prints usage for --help, and no token', () => {
    const result = runTokenCli(['--help']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.join('\n')).toContain('Usage: roster token <name>');
    expect(result.stdout.join('\n')).not.toContain('rst_');
  });
});

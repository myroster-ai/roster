/**
 * `roster passkey <name>`: the operator's way to a link. It must make a link
 * the server accepts, for the right person, and refuse plainly otherwise.
 */

import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemoryPasskeyStore } from '@roster/db';
import { runPasskeyCli } from '../src/passkey-cli';
import { ApproverPasskeys } from '../src/passkeys';
import { formatTokenEntry, generateToken, parseTokenEntries } from '../src/token-auth';

const KEY = randomBytes(32);
const TOKENS = formatTokenEntry('alice', generateToken());
const ENV = {
  ROSTER_TOKENS: TOKENS,
  ROSTER_SIGN_IN_KEY: KEY.toString('base64'),
  ROSTER_PUBLIC_URL: 'https://roster.example.com',
};

const server = new ApproverPasskeys({
  store: new InMemoryPasskeyStore(),
  publicOrigin: ENV.ROSTER_PUBLIC_URL,
  signInKey: KEY,
  entries: parseTokenEntries(TOKENS),
});

const linkIn = (stdout: string[]) =>
  new URL(stdout.find((l) => l.startsWith('https://')) as string);

describe('roster passkey', () => {
  it('prints a link that registers a passkey for that person', async () => {
    const result = await runPasskeyCli(['alice'], ENV);
    expect(result.exitCode).toBe(0);
    const url = linkIn(result.stdout);
    expect(url.origin + url.pathname).toBe('https://roster.example.com/passkeys/add');
    expect((await server.readLink(['add'], url.searchParams.get('e') ?? ''))?.entry.name).toBe(
      'alice',
    );
    expect(result.stdout.join('\n')).toContain('Never paste it into an assistant');
  });

  it('prints a link that replaces their passkeys with --reset, on the add page', async () => {
    const result = await runPasskeyCli(['alice', '--reset'], ENV);
    const url = linkIn(result.stdout);
    expect(url.pathname).toBe('/passkeys/add');
    const op = await server.readLink(['add', 'replace'], url.searchParams.get('e') ?? '');
    expect(op?.kind).toBe('replace');
  });

  it('prints a link that turns passkey approval off with --off', async () => {
    const result = await runPasskeyCli(['alice', '--off'], ENV);
    const url = linkIn(result.stdout);
    expect(url.pathname).toBe('/passkeys/off');
    expect((await server.readLink(['off'], url.searchParams.get('r') ?? ''))?.kind).toBe('off');
    expect(result.stdout.join('\n')).toContain('can turn off their passkey approval');
  });

  it('refuses a name that is not in ROSTER_TOKENS', async () => {
    const result = await runPasskeyCli(['mallory'], ENV);
    expect(result).toMatchObject({ exitCode: 1, stdout: [] });
    expect(result.stderr[0]).toContain('No one is named "mallory"');
  });

  it('refuses without the settings a link needs', async () => {
    const noTokens = await runPasskeyCli(['alice'], { ...ENV, ROSTER_TOKENS: '' });
    expect(noTokens.stderr[0]).toContain('Neither ROSTER_TOKENS nor ROSTER_TOKEN is set');
    const noSignIn = await runPasskeyCli(['alice'], { ...ENV, ROSTER_SIGN_IN_KEY: '' });
    expect(noSignIn.stderr[0]).toContain('Set ROSTER_SIGN_IN_KEY and ROSTER_PUBLIC_URL');
    const badUrl = await runPasskeyCli(['alice'], { ...ENV, ROSTER_PUBLIC_URL: 'http://x' });
    expect(badUrl.exitCode).toBe(1);
    expect(badUrl.stdout).toEqual([]);
  });

  it('shows how to use it for anything else', async () => {
    for (const args of [
      [],
      ['alice', 'bob'],
      ['--reset'],
      ['alice', '--reset', '--off'],
      ['alice', '--x'],
    ]) {
      const result = await runPasskeyCli(args, ENV);
      expect(result.exitCode).toBe(2);
      expect(result.stderr[0]).toBe('Usage: roster passkey <name> [--reset | --off]');
    }
    expect((await runPasskeyCli(['--help'], ENV)).exitCode).toBe(0);
  });
});

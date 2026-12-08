/**
 * The startup graph must actually expose the connector and the seeded account,
 * without ever surfacing token material — and must refuse to start in every
 * configuration that would look healthy while being unable to do its job.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { FakeKms } from '@roster/testkit';
import type { KmsConnector } from '@roster/vault';
import {
  buildDeps,
  devProviderAccountId,
  openPool,
  refuseUnenforcedRls,
  parseSeedSpecs,
  SHELL_ONLY_VARS,
  type BuildResult,
  type Env,
  readPort,
} from '../src/deps';

const TOKEN = 'lin_api_seedtoken_aaaaaaaaaaaaaaaaaaaa';
const OTHER = 'lin_api_seedtoken_bbbbbbbbbbbbbbbbbbbb';

function devEnv(extra: Env = {}): Env {
  return { ROSTER_ALLOW_DEV_OWNER: '1', ROSTER_DEV_OWNER: 'owner-1', ...extra };
}

describe('parseSeedSpecs', () => {
  it('parses explicit provider:alias:ENV_VAR entries', () => {
    const specs = parseSeedSpecs({
      ROSTER_DEV_SEED: 'linear:business:LINEAR_API_KEY, linear:personal:LINEAR_OTHER',
    });
    expect(specs).toEqual([
      { provider: 'linear', alias: 'business', envVar: 'LINEAR_API_KEY' },
      { provider: 'linear', alias: 'personal', envVar: 'LINEAR_OTHER' },
    ]);
  });

  it('falls back to LINEAR_API_KEY so the single-account case needs no config', () => {
    expect(parseSeedSpecs({ LINEAR_API_KEY: TOKEN })).toEqual([
      { provider: 'linear', alias: 'business', envVar: 'LINEAR_API_KEY' },
    ]);
    expect(parseSeedSpecs({ LINEAR_API_KEY: TOKEN, ROSTER_DEV_ALIAS: 'acme' })[0]?.alias).toBe(
      'acme',
    );
  });

  it('seeds nothing when no token config is present', () => {
    expect(parseSeedSpecs({})).toEqual([]);
  });

  it('rejects a malformed entry rather than silently skipping it', () => {
    expect(() => parseSeedSpecs({ ROSTER_DEV_SEED: 'linear:business' })).toThrow(
      /provider:alias:ENV_VAR/,
    );
  });

  it('rejects an entry with too many fields instead of dropping the tail', () => {
    // Destructuring alone would take the first three and silently discard
    // ":KEY", so a stray colon in an env var name would go unnoticed.
    expect(() => parseSeedSpecs({ ROSTER_DEV_SEED: 'linear:business:MY:KEY' })).toThrow(
      /provider:alias:ENV_VAR/,
    );
  });
});

describe('.env.example contract', () => {
  const example = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '../.env.example'),
    'utf8',
  );

  /** Variable names with an active (uncommented) assignment. */
  const assigned = example
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'))
    .map((l) => l.split('=')[0]?.trim())
    .filter((n): n is string => Boolean(n));

  it('never actively assigns a variable that .env.local cannot honour', () => {
    // Copying .env.example to .env.local must not yield a line that looks
    // enabled but does nothing — ROSTER_ALLOW_DEV_OWNER gates whether the file
    // is read at all, so it can never switch itself on from inside it.
    for (const shellOnly of SHELL_ONLY_VARS) {
      expect(assigned).not.toContain(shellOnly);
    }
  });

  it('still documents the shell-only variables, just commented out', () => {
    for (const shellOnly of SHELL_ONLY_VARS) {
      expect(example).toContain(shellOnly);
    }
  });

  it('keeps PORT assignable from the file', () => {
    // PORT used to be read at module scope, before the file loaded. It is now
    // read inside main() after the load, so it belongs in the honoured section.
    expect(assigned).toContain('PORT');
  });
});

describe('devProviderAccountId', () => {
  it('is stable per token and distinct across tokens and providers', () => {
    expect(devProviderAccountId('linear', TOKEN)).toBe(devProviderAccountId('linear', TOKEN));
    expect(devProviderAccountId('linear', TOKEN)).not.toBe(devProviderAccountId('linear', OTHER));
    expect(devProviderAccountId('linear', TOKEN)).not.toBe(devProviderAccountId('notion', TOKEN));
  });

  it('never embeds the token', () => {
    expect(devProviderAccountId('linear', TOKEN)).not.toContain(TOKEN);
  });
});

/**
 * A malformed connection string must name the VARIABLE.
 *
 * postgres.js parses with `new URL`, so Node's failure is the bare
 * `TypeError: Invalid URL` — no variable, no value, deliberately not the input.
 * With two connection strings in play that is a coin flip, and it reached an
 * operator as `Roster gateway failed to start: Invalid URL`, naming neither the
 * setting nor the mistake.
 */
describe('openPool', () => {
  const boom = () => {
    throw new TypeError('Invalid URL');
  };

  it('names the variable that could not be parsed', () => {
    expect(() => openPool(boom, 'nonsense', 'DATABASE_URL')).toThrow(/DATABASE_URL/);
    expect(() => openPool(boom, 'nonsense', 'ROSTER_REFRESHER_DATABASE_URL')).toThrow(
      /ROSTER_REFRESHER_DATABASE_URL/,
    );
  });

  it('describes the mistake that actually happens', () => {
    // The real deploy failure: a line meant for a bulk editor pasted into a
    // single value field, so the value began with its own variable name.
    expect(() => openPool(boom, 'DATABASE_URL=postgresql://x', 'DATABASE_URL')).toThrow(/pasting/i);
  });

  it('NEVER echoes the value, which holds the password', () => {
    const secret = 'postgresql://roster_app:hunter2@db.internal:5432/postgres';
    try {
      openPool(boom, secret, 'DATABASE_URL');
      expect.unreachable('should have thrown');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).not.toContain('hunter2');
      expect(message).not.toContain('db.internal');
    }
  });

  it('passes a good string straight through', () => {
    expect(openPool((u) => `pool:${u}`, 'postgresql://h/db', 'DATABASE_URL')).toBe(
      'pool:postgresql://h/db',
    );
  });

  it('does NOT disguise a real driver fault as a configuration mistake', () => {
    // Only a parse failure is rewritten. Anything else is the driver telling us
    // something true, and burying it under "check your variable" would send the
    // next person to the wrong place entirely.
    const real = new Error('too many connections');
    expect(() =>
      openPool(
        () => {
          throw real;
        },
        'postgresql://h/db',
        'DATABASE_URL',
      ),
    ).toThrow(real);
  });
});

describe('buildDeps', () => {
  it('refuses to start outside dev mode with no database', async () => {
    // It used to start, pass its health check and answer every tool call with
    // an error. A server that cannot store an account has no job to do.
    await expect(buildDeps({})).rejects.toThrow(/DATABASE_URL is not set/);
  });

  it('still boots when Gmail is not configured', async () => {
    // The regression this guards: Gmail declares clientRegistration 'static',
    // and readStaticClients THROWS when a static connector has no credentials.
    // Registering it unconditionally would take down every install running
    // Linear alone.
    const { notes } = await buildDeps(devEnv());
    expect(notes.join(' ')).toMatch(/Gmail connector not registered/i);
  });

  it('does not offer Gmail as a provider until it is configured', async () => {
    const { deps } = await buildDeps(devEnv());
    expect((deps.router?.providers() ?? []).map((p) => p.id)).not.toContain('gmail');
  });

  it('records how to switch on each connector that is off', async () => {
    // The startup log tells whoever runs Roster. This list is what the
    // assistant is given when someone asks it to connect one of them.
    const { deps } = await buildDeps(devEnv());
    const off = deps.notEnabled ?? [];
    expect(off.map((c) => c.id)).toEqual(['gmail']);
    const gmail = off.find((c) => c.id === 'gmail');
    expect(gmail?.displayName).toBe('Gmail');
    expect(gmail?.setup).toContain('ROSTER_OAUTH_GMAIL_CLIENT_ID');
    expect(gmail?.setup).toContain('ROSTER_OAUTH_GMAIL_CLIENT_SECRET');
  });

  it('does not list a connector as off once it is configured', async () => {
    const { deps } = await buildDeps(
      devEnv({
        ROSTER_OAUTH_GMAIL_CLIENT_ID: '1234.apps.googleusercontent.com',
        ROSTER_OAUTH_GMAIL_CLIENT_SECRET: 'GOCSPX-not-a-real-secret',
      }),
    );
    expect(deps.notEnabled ?? []).toEqual([]);
  });

  it('registers Gmail once both credentials are present', async () => {
    const { deps } = await buildDeps(
      devEnv({
        ROSTER_OAUTH_GMAIL_CLIENT_ID: '1234.apps.googleusercontent.com',
        ROSTER_OAUTH_GMAIL_CLIENT_SECRET: 'GOCSPX-not-a-real-secret',
      }),
    );
    expect((deps.router?.providers() ?? []).map((p) => p.id)).toContain('gmail');
    expect(deps.router?.handles('gmail_search_threads')).toBe(true);
  });

  it('fails the boot when Gmail is half-configured, naming the missing variable', async () => {
    // The other half of the gate: presence of EITHER variable means intent, so
    // a typo in the second one is a loud startup failure rather than a
    // connector that silently disappeared.
    await expect(buildDeps(devEnv({ ROSTER_OAUTH_GMAIL_CLIENT_ID: '1.apps' }))).rejects.toThrow(
      /ROSTER_OAUTH_GMAIL_CLIENT_SECRET/,
    );
  });

  it('wires the connector router in dev mode', async () => {
    const { deps } = await buildDeps(devEnv());
    const providers = deps.router?.providers() ?? [];
    expect(providers.map((p) => p.id)).toContain('linear');
    // The regression this test exists for: connector tools must be reachable.
    expect(deps.router?.handles('linear_list_issues')).toBe(true);
  });

  it('seeds the configured alias against the dev owner', async () => {
    const { deps } = await buildDeps(devEnv({ LINEAR_API_KEY: TOKEN, ROSTER_DEV_ALIAS: 'acme' }));
    const listed = await deps.accounts?.listAccounts('owner-1');
    expect(listed?.map((a) => a.alias)).toEqual(['acme']);
    expect(listed?.[0]?.provider).toBe('linear');
  });

  it('scopes seeded accounts to the dev owner only', async () => {
    const { deps } = await buildDeps(devEnv({ LINEAR_API_KEY: TOKEN }));
    expect(await deps.accounts?.listAccounts('someone-else')).toEqual([]);
  });

  it('keeps token material out of the listed account DTOs', async () => {
    const { deps } = await buildDeps(devEnv({ LINEAR_API_KEY: TOKEN }));
    const listed = await deps.accounts?.listAccounts('owner-1');
    expect(JSON.stringify(listed)).not.toContain(TOKEN);
  });

  it('resolves the seeded alias back to the original token', async () => {
    const { deps } = await buildDeps(devEnv({ LINEAR_API_KEY: TOKEN }));
    const resolved = await deps.accounts?.getAccessToken({
      ownerId: 'owner-1',
      provider: 'linear',
      alias: 'business',
    });
    expect(resolved?.accessToken).toBe(TOKEN);
  });

  it('routes two aliases to their own tokens', async () => {
    const { deps } = await buildDeps(
      devEnv({
        ROSTER_DEV_SEED: 'linear:business:LINEAR_A,linear:personal:LINEAR_B',
        LINEAR_A: TOKEN,
        LINEAR_B: OTHER,
      }),
    );
    const a = await deps.accounts?.getAccessToken({
      ownerId: 'owner-1',
      provider: 'linear',
      alias: 'business',
    });
    const b = await deps.accounts?.getAccessToken({
      ownerId: 'owner-1',
      provider: 'linear',
      alias: 'personal',
    });
    expect(a?.accessToken).toBe(TOKEN);
    expect(b?.accessToken).toBe(OTHER);
  });

  it('reports a skipped seed when the named env var is missing, and keeps booting', async () => {
    const { deps, notes } = await buildDeps(
      devEnv({ ROSTER_DEV_SEED: 'linear:business:NOT_SET_ANYWHERE' }),
    );
    expect(notes.join(' ')).toMatch(/Skipped seed linear:business/);
    expect(deps.router).toBeDefined();
  });

  it('refuses the same token under two aliases, and says so without leaking it', async () => {
    const { notes } = await buildDeps(
      devEnv({
        ROSTER_DEV_SEED: 'linear:business:LINEAR_A,linear:personal:LINEAR_B',
        LINEAR_A: TOKEN,
        LINEAR_B: TOKEN,
      }),
    );
    const joined = notes.join(' ');
    expect(joined).toMatch(/Failed to seed linear:personal/);
    expect(joined).not.toContain(TOKEN);
  });

  it('never names a token value in the startup notes', async () => {
    const { notes } = await buildDeps(devEnv({ LINEAR_API_KEY: TOKEN }));
    const joined = notes.join(' ');
    expect(joined).not.toContain(TOKEN);
    expect(joined).toMatch(/from LINEAR_API_KEY/);
  });
});

/**
 * The vault key.
 *
 * Exactly one key protects stored tokens, and the process must know which. The
 * refusals below are the configurations where it would not: two keys, or a
 * database with none.
 *
 * The database here is never connected to: postgres.js dials lazily, so
 * building the store opens no socket. The startup probes that do issue a query
 * fail against it, and are written to warn rather than stop the boot.
 */
const UNUSED_DB = 'postgres://roster:roster@127.0.0.1:1/roster';

/** 32 zero bytes. A valid key SHAPE, and obviously not anybody's real one. */
const MASTER_KEY = Buffer.alloc(32).toString('base64');

/** A connector that hands back the in-process double instead of dialling Google. */
function fakeKmsConnector(kms: FakeKms): KmsConnector {
  return async () => kms;
}

/**
 * Build, and report the failure as a value.
 *
 * Caught rather than `.rejects`, so that a build which wrongly SUCCEEDS still
 * gets its pool closed. Otherwise breaking a refusal makes this file die on a
 * leaked connection instead of reporting the assertion that failed.
 */
async function refusal(env: Env): Promise<string> {
  const outcome: BuildResult | Error = await buildDeps(env).catch((err: unknown) =>
    err instanceof Error ? err : new Error(String(err)),
  );
  if (!(outcome instanceof Error)) {
    await outcome.close?.();
    throw new Error('buildDeps started in a configuration it must refuse');
  }
  return outcome.message;
}

describe('vault key selection', () => {
  it('refuses a database with no vault key', async () => {
    // The alternative is a key generated per boot: it encrypts happily, and
    // every stored token is unreadable after the next restart.
    expect(await refusal({ DATABASE_URL: UNUSED_DB })).toMatch(/no vault key is configured/);
  });

  it('refuses it in dev mode too — the tokens are just as lost there', async () => {
    expect(await refusal(devEnv({ DATABASE_URL: UNUSED_DB }))).toMatch(
      /no vault key is configured/,
    );
  });

  it('tells the operator how to make a key', async () => {
    expect(await refusal({ DATABASE_URL: UNUSED_DB })).toContain('openssl rand -base64 32');
  });

  it('persists under a master key from the environment', async () => {
    const { deps, notes, close } = await buildDeps({
      DATABASE_URL: UNUSED_DB,
      ROSTER_MASTER_KEY: MASTER_KEY,
    });
    try {
      expect(deps.accounts).toBeDefined();
      expect(notes.join(' ')).toMatch(/Vault key: master key from ROSTER_MASTER_KEY/);
    } finally {
      await close?.();
    }
  });

  it('refuses a master key that is not 32 bytes, without repeating it', async () => {
    const short = Buffer.from('this-is-definitely-not-32-bytes').toString('base64');
    const message = await refusal({ DATABASE_URL: UNUSED_DB, ROSTER_MASTER_KEY: short });
    expect(message).toMatch(/ROSTER_MASTER_KEY is not a base64-encoded 32-byte key/);
    // A malformed key is still somebody's attempt at a key.
    expect(message).not.toContain(short);
  });

  it('refuses a master key AND a KMS key together', async () => {
    // Nothing on a row says which key wrapped it. A process holding both would
    // have to guess, and guessing wrong reads as corrupted data.
    const kms = new FakeKms();
    const message = await refusal({
      DATABASE_URL: UNUSED_DB,
      ROSTER_MASTER_KEY: MASTER_KEY,
      ROSTER_KMS_KEY: kms.cryptoKeyName,
    });
    expect(message).toMatch(/ROSTER_KMS_KEY and ROSTER_MASTER_KEY are both set/);
  });

  it('never puts the master key in the startup notes', async () => {
    const { notes, close } = await buildDeps({
      DATABASE_URL: UNUSED_DB,
      ROSTER_MASTER_KEY: MASTER_KEY,
    });
    try {
      expect(notes.join('\n')).not.toContain(MASTER_KEY);
    } finally {
      await close?.();
    }
  });

  it('encrypts and reads back a real token under the master key', async () => {
    const { deps } = await buildDeps(
      devEnv({ LINEAR_API_KEY: TOKEN, ROSTER_MASTER_KEY: MASTER_KEY }),
    );
    const resolved = await deps.accounts?.getAccessToken({
      ownerId: 'owner-1',
      provider: 'linear',
      alias: 'business',
    });
    expect(resolved?.accessToken).toBe(TOKEN);
  });

  it('uses a throwaway key when nothing is persisted, and says so', async () => {
    const { notes } = await buildDeps(devEnv());
    expect(notes.join(' ')).toMatch(/Vault key: generated for this run only/);
  });

  it('persists under Google Cloud KMS once the key answers a probe', async () => {
    const kms = new FakeKms();
    const { deps, notes, close } = await buildDeps(
      { DATABASE_URL: UNUSED_DB, ROSTER_KMS_KEY: kms.cryptoKeyName },
      { kmsConnector: fakeKmsConnector(kms) },
    );
    try {
      expect(deps.accounts).toBeDefined();
      expect(notes.join(' ')).toMatch(/Google Cloud KMS/);
      // The probe is what startup trusts — prove it actually happened.
      expect(kms.calls).toEqual(['encrypt:32', 'decrypt:64']);
    } finally {
      await close?.();
    }
  });

  it('refuses to start when the KMS key is configured but unusable', async () => {
    // The failure this whole design exists to prevent: an env var that names a
    // key nobody can decrypt with must not read as "KMS is configured".
    const failing: KmsConnector = () => Promise.reject(new Error('PERMISSION_DENIED'));
    await expect(
      buildDeps(
        {
          DATABASE_URL: UNUSED_DB,
          ROSTER_KMS_KEY: 'projects/p/locations/global/keyRings/r/cryptoKeys/k',
        },
        { kmsConnector: failing },
      ),
    ).rejects.toThrow(/PERMISSION_DENIED/);
  });

  it('rejects a malformed key name before dialling anything', async () => {
    let dialled = false;
    const connector: KmsConnector = async () => {
      dialled = true;
      return new FakeKms();
    };
    await expect(
      buildDeps({ ROSTER_KMS_KEY: 'roster-vault' }, { kmsConnector: connector }),
    ).rejects.toThrow(/not a Cloud KMS CryptoKey resource name/);
    expect(dialled).toBe(false);
  });

  it('encrypts real tokens through KMS, not the local wrapper', async () => {
    // End to end: a seeded token is wrapped by KMS and read back through it.
    // Without this KMS could be configured while the vault still used the local wrapper.
    const kms = new FakeKms();
    const { deps } = await buildDeps(
      devEnv({ LINEAR_API_KEY: TOKEN, ROSTER_KMS_KEY: kms.cryptoKeyName }),
      { kmsConnector: fakeKmsConnector(kms) },
    );

    const resolved = await deps.accounts?.getAccessToken({
      ownerId: 'owner-1',
      provider: 'linear',
      alias: 'business',
    });
    expect(resolved?.accessToken).toBe(TOKEN);

    // Exactly: the startup probe, then ONE wrap for the seeded token, then ONE
    // unwrap to read it. Under LocalKeyWrapper this list would stop at the
    // probe — and one KMS call per token operation is the envelope's whole
    // point, so an extra call here would be a regression too.
    //
    // The `32` matters as much as the count: what reaches KMS is a 32-byte DEK,
    // never the 39-character token. Envelope encryption in one assertion.
    expect(kms.calls).toEqual(['encrypt:32', 'decrypt:64', 'encrypt:32', 'decrypt:64']);
  });
});

describe('tenant isolation at startup (ROSTER-9)', () => {
  const unenforced = { role: 'postgres', enforced: false, reason: 'the role is a superuser' };

  it('refuses to start when the database does not enforce row-level security', () => {
    expect(() => refuseUnenforcedRls(unenforced, {})).toThrow(
      /not enforced: the role is a superuser.*"postgres".*ROSTER_ALLOW_UNENFORCED_RLS=1/s,
    );
  });

  it('starts when it is enforced, and refuses when the schema is not there', () => {
    expect(() => refuseUnenforcedRls({ role: 'roster_app', enforced: true }, {})).not.toThrow();
    // No row from the catalog means the table is missing: an answer, not an
    // unreachable database, so it refuses. A probe that cannot run only warns.
    expect(() =>
      refuseUnenforcedRls(
        {
          role: 'unknown',
          enforced: false,
          reason: 'table connected_accounts was not found (run "roster migrate" first)',
        },
        {},
      ),
    ).toThrow(/was not found \(run "roster migrate" first\)\. Every person/);
  });

  it('starts anyway in dev mode, or when the operator opts in with exactly 1', () => {
    expect(() => refuseUnenforcedRls(unenforced, { ROSTER_ALLOW_DEV_OWNER: '1' })).not.toThrow();
    expect(() =>
      refuseUnenforcedRls(unenforced, { ROSTER_ALLOW_UNENFORCED_RLS: '1' }),
    ).not.toThrow();
    for (const value of ['true', 'yes', '0', '']) {
      expect(() =>
        refuseUnenforcedRls(unenforced, { ROSTER_ALLOW_UNENFORCED_RLS: value }),
      ).toThrow();
    }
  });
});

describe.skipIf(!process.env.ROSTER_TEST_DATABASE_URL)(
  'tenant isolation at startup, against Postgres (ROSTER-9)',
  () => {
    it('refuses to start as a role that bypasses row-level security', async () => {
      // CI's test database connects as its superuser: exactly the deployment
      // the check is for. This is buildDeps itself, not the decision alone.
      await expect(
        buildDeps({
          DATABASE_URL: process.env.ROSTER_TEST_DATABASE_URL,
          ROSTER_MASTER_KEY: MASTER_KEY,
        }),
      ).rejects.toThrow(/row-level security is not enforced/);
    });
  },
);

describe('the refresh sweep check at startup', () => {
  /**
   * Two outcomes that must stay DIFFERENT, and used to be one edit apart.
   *
   * The check refuses the boot when the database answers "this role cannot
   * sweep", because that failure is otherwise silent — an empty result reads as
   * a lease held elsewhere and tokens go stale with nothing raised. But a probe
   * that cannot RUN must only warn, or an unreachable database becomes a new
   * reason the server will not start.
   *
   * Those two lived in one try/catch that told them apart by matching the error
   * text with `startsWith`. Rewording the message — a comment-level edit — would
   * have turned the refusal into a note and let the gateway boot with a refresher
   * that silently does nothing. The verdict now sits outside the try, so the two
   * paths cannot be merged by an innocent edit; these assertions are what say so.
   */
  it('warns but still boots when the probe cannot reach the database', async () => {
    const kms = new FakeKms();
    const { deps, notes, close } = await buildDeps(
      { DATABASE_URL: UNUSED_DB, ROSTER_KMS_KEY: kms.cryptoKeyName },
      { kmsConnector: fakeKmsConnector(kms) },
    );
    try {
      // Booted at all: the unreachable probe did not become a startup failure.
      expect(deps.accounts).toBeDefined();
      expect(notes.join('\n')).toMatch(/Refresh sweep: could not determine capability/);
      // Neither does the posture probe that could not run (ROSTER-9).
      expect(notes.join('\n')).toMatch(/Tenant isolation: could not determine RLS posture/);
      // And specifically NOT the refusal — an unanswerable probe is not a verdict.
      expect(notes.join('\n')).not.toMatch(/Token refresh cannot work/);
    } finally {
      await close?.();
    }
  });

  it('reports which connection the refresher is using', async () => {
    // The note is the only startup signal distinguishing "refresh has its own
    // role" from "refresh is quietly sharing the app connection" — the exact
    // configuration in which refresh quietly stopped working.
    const kms = new FakeKms();
    const { notes, close } = await buildDeps(
      { DATABASE_URL: UNUSED_DB, ROSTER_KMS_KEY: kms.cryptoKeyName },
      { kmsConnector: fakeKmsConnector(kms) },
    );
    try {
      expect(notes.join('\n')).toMatch(/Refresh store: sharing DATABASE_URL/);
    } finally {
      await close?.();
    }
  });

  it('opens a second pool only when the refresher URL is set, and closes it', async () => {
    // close() must handle both shapes: two pools when the URLs differ, one when
    // they do not. Closing a shared handle twice turns a clean shutdown into an
    // error on the way out, which is why the fallback is compared by identity.
    const kms = new FakeKms();
    const { notes, close } = await buildDeps(
      {
        DATABASE_URL: UNUSED_DB,
        ROSTER_REFRESHER_DATABASE_URL: UNUSED_DB.replace('/roster', '/roster_refresh'),
        ROSTER_KMS_KEY: kms.cryptoKeyName,
      },
      { kmsConnector: fakeKmsConnector(kms) },
    );
    expect(notes.join('\n')).toMatch(/Refresh store: separate connection/);
    await expect(close?.()).resolves.not.toThrow();
  });
});

describe('the connect callback a provider is told to use', () => {
  /**
   * This value is REGISTERED WITH THE PROVIDER. Getting it wrong does not fail
   * at boot: the gateway starts, the catalog looks right, and connecting an
   * account fails later in a way that reads as the provider's fault.
   */
  const base = {
    ROSTER_ALLOW_DEV_OWNER: '1',
    ROSTER_DEV_SEED: '',
  };

  it('uses ROSTER_PUBLIC_URL rather than loopback', async () => {
    // The deploy bug this guards: registering
    // http://127.0.0.1:8080/connect/<provider>/callback with a provider from a
    // server that knew its own public address.
    const { notes } = await buildDeps({ ...base, ROSTER_PUBLIC_URL: 'http://localhost:3333' });
    expect(notes.join('\n')).toContain('http://localhost:3333/connect/<provider>/callback');
    expect(notes.join('\n')).not.toContain('127.0.0.1');
  });

  it('does not double the slash when the URL ends in one', async () => {
    // The callback must match what is registered with the provider exactly.
    const { notes } = await buildDeps({ ...base, ROSTER_PUBLIC_URL: 'http://localhost:3333/' });
    expect(notes.join('\n')).toContain('http://localhost:3333/connect/<provider>/callback');
  });

  it('refuses a public URL it cannot parse, rather than falling back to loopback', async () => {
    await expect(buildDeps({ ...base, ROSTER_PUBLIC_URL: 'roster.example' })).rejects.toThrow(
      /ROSTER_PUBLIC_URL is not a valid/,
    );
  });

  it('uses loopback only when the server knows no URL for itself', async () => {
    const { notes } = await buildDeps({ ...base, PORT: '4444' });
    expect(notes.join('\n')).toContain('http://127.0.0.1:4444/connect/<provider>/callback');
  });
});

describe('the port to listen on', () => {
  it('defaults to 8080 when PORT is unset or blank', () => {
    expect(readPort({})).toBe(8080);
    // Blank is what an unset optional variable looks like when a Compose file
    // passes it through.
    expect(readPort({ PORT: '' })).toBe(8080);
    expect(readPort({ PORT: '  ' })).toBe(8080);
  });

  it('uses PORT when it is a port', () => {
    expect(readPort({ PORT: '4444' })).toBe(4444);
    expect(readPort({ PORT: ' 65535 ' })).toBe(65535);
  });

  it.each(['0', '65536', 'eight', '80.5', '-1', '8080;'])(
    'refuses PORT=%s instead of listening on a port nobody chose',
    (value) => {
      // Node reads 0 and NaN alike as "any free port".
      expect(() => readPort({ PORT: value })).toThrow(/not a port number/);
    },
  );
});

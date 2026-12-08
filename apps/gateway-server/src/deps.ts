/**
 * Startup dependency graph for the gateway.
 *
 * Built ONCE at startup, against the real `UpstreamDispatcher`. Deps are
 * process-wide and owner-agnostic; the per-session server binds them to the
 * caller's verified owner id.
 *
 * The same graph is what the test harness builds against fakes. Keeping the two
 * in step matters: a server whose wiring exists only in its tests starts, looks
 * healthy, and can reach no connector.
 *
 * DEV MODE (`ROSTER_ALLOW_DEV_OWNER=1`) may additionally run with an in-memory
 * account store and an env-driven seed, so a real provider token can be
 * exercised end-to-end without a database. Outside dev mode a database is
 * required, and so is a vault key.
 */

import { createHash, randomBytes } from 'node:crypto';
import { redactSecrets, registerSecretPattern } from '@roster/redaction';
import { ConnectorRegistry } from '@roster/connector-sdk';
import { BUNDLED_CONNECTORS } from './bundled-connectors.js';
import { AccountService, ConnectService } from '@roster/accounts';
import {
  LocalKeyWrapper,
  createGcpKmsKeyWrapper,
  type KeyWrapper,
  type KmsConnector,
} from '@roster/vault';
import {
  DEFAULT_REFRESH_SAFETY_MARGIN_MS,
  systemClock,
  type AccountDirectory,
  type AccountStore,
  type ProviderClient,
} from '@roster/core-domain';
import { PendingAuthorizationStore } from '@roster/oauth';
import type { OAuthClientStore, PasskeyStore, RlsPosture } from '@roster/db';
import { publicBaseUrl } from './brand.js';
import { ConnectFlow } from './connect-flow.js';
import { ConnectorRouter } from './connector-router.js';
import { UpstreamDispatcher } from './upstream-http.js';
import { RateLimiter } from './rate-limit.js';
import { RevokeService } from './revoke-service.js';
import { envPrefixFor, isStaticClientConfigured, readStaticClients } from './static-clients.js';
import { OAuthProviderClient, OnDemandRefresher } from './token-refresh.js';
import type { NotEnabledConnector } from './server.js';

export type Env = Record<string, string | undefined>;

export interface GatewayDeps {
  router?: ConnectorRouter;
  accounts?: AccountService;
  connectFlow?: ConnectFlow;
  /** Provider-side revocation on disconnect. Absent = Roster deletes its copy only. */
  revoker?: RevokeService;
  /** Connectors this build has that this install has not switched on. */
  notEnabled?: NotEnabledConnector[];
  /** The router's limiter, shared with Roster's own tools. */
  rateLimiter?: RateLimiter;
  /** Passkeys that approve changes (passkeys.ts). In the same database as the accounts. */
  passkeys?: PasskeyStore;
}

export interface BuildResult {
  deps: GatewayDeps;
  /** Human-readable startup lines. Never contains secrets. */
  notes: string[];
  /** Releases the DB pool, when the chosen store holds one. */
  close?: () => Promise<void>;
}

/** One dev account to pre-load: `provider:alias:ENV_VAR_HOLDING_THE_TOKEN`. */
export interface SeedSpec {
  provider: string;
  alias: string;
  envVar: string;
}

/**
 * Variables that CANNOT come from `.env.local` and must be set in the environment
 * before the process starts.
 *
 * Only `ROSTER_ALLOW_DEV_OWNER` qualifies: it gates whether the file is read at
 * all, so it cannot enable itself from inside the file. (`PORT` used to belong
 * here too, because it was read at module scope before the file loaded; it is
 * now read inside `main()` after the load, so the file honours it.)
 *
 * Asserted against `.env.example` in the tests, so the docs and the loader can
 * never drift apart again.
 */
export const SHELL_ONLY_VARS = ['ROSTER_ALLOW_DEV_OWNER'] as const;

/**
 * The port to listen on: `PORT`, or 8080.
 *
 * A blank value counts as unset. Anything else that is not a port is refused,
 * because the alternative is worse than it sounds: `Number('')` is 0 and
 * `Number('eight')` is NaN, and Node treats both as "pick any free port" — a
 * gateway that starts cleanly on a port nobody chose, behind a proxy pointed
 * at the one somebody did.
 */
export function readPort(env: Env): number {
  const raw = env.PORT?.trim();
  if (!raw) return 8080;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port < 1 || port > 65535) {
    throw new Error(`PORT=${raw.slice(0, 20)} is not a port number (1-65535).`);
  }
  return port;
}

export function isDevMode(env: Env): boolean {
  return env.ROSTER_ALLOW_DEV_OWNER === '1';
}

/**
 * Refuse to start when the database does not enforce tenant isolation
 * (ROSTER-9).
 *
 * Connected as a superuser, a BYPASSRLS role or the tables' owner, Postgres
 * returns every person's rows and isolation rests on Roster's own WHERE
 * clauses alone. That used to be a warning in the log, easy to miss on a
 * deployment that does not use the bundled compose file. It now stops the
 * boot, except in dev mode and when the operator sets
 * ROSTER_ALLOW_UNENFORCED_RLS=1 on purpose.
 *
 * Any answer the database gives that is not "enforced" refuses, including one
 * where it could not report the role's privileges, as the sweep check does. A
 * probe that cannot run at all only warns (see buildDeps): an unreachable
 * database must not become a new reason the server will not start.
 */
export function refuseUnenforcedRls(posture: RlsPosture, env: Env): void {
  if (posture.enforced) return;
  if (isDevMode(env) || env.ROSTER_ALLOW_UNENFORCED_RLS === '1') return;
  const as = posture.role === 'unknown' ? '' : ` (connected as "${posture.role}")`;
  throw new Error(
    `Postgres row-level security is not enforced: ${posture.reason}${as}. Every person's ` +
      `rows would be readable by every query, with isolation left to Roster's own filters. ` +
      `Run "roster migrate" if the schema has not been applied, and point DATABASE_URL at ` +
      `the roster_app role and ROSTER_REFRESHER_DATABASE_URL at roster_refresher ` +
      `(docs/configuration.md, "Database roles"). Or set ROSTER_ALLOW_UNENFORCED_RLS=1 to ` +
      `start anyway.`,
  );
}

/**
 * Open a pool, and say WHICH variable was wrong when the string will not parse.
 *
 * postgres.js parses the connection string with `new URL`, and Node's failure is
 * the bare `TypeError: Invalid URL` — no variable, no value, and deliberately
 * not the input. On a server reading two connection strings that is a coin
 * flip, and it reaches the operator as `Roster gateway failed to start: Invalid
 * URL`, which names neither the setting nor the mistake.
 *
 * That is not hypothetical: a deploy failed exactly this way after a variable
 * was pasted with its own name still in the value
 * (`DATABASE_URL=postgresql://…`), which is the natural error when copying a
 * line meant for a bulk editor into a single field.
 *
 * The VALUE is never echoed — it contains the password. The variable name and
 * the rule are enough to fix it, and are safe to print.
 */
export function openPool<T>(open: (url: string) => T, url: string, varName: string): T {
  try {
    return open(url);
  } catch (err) {
    // Only a parse failure is rewritten. Anything else is a real fault from the
    // driver and must not be disguised as a configuration mistake.
    if (err instanceof TypeError) {
      throw new Error(
        `${varName} is not a valid Postgres connection string. It must begin with ` +
          `"postgresql://" and contain nothing before it — a common cause is pasting ` +
          `"${varName}=postgresql://…" into the value instead of just the URL.`,
      );
    }
    throw err;
  }
}

/**
 * Default dev owner. A UUID, not a friendly string, because `owner_id` is a
 * `uuid` column — a plain "dev-owner" inserts fine into the in-memory double and
 * is rejected by Postgres, which is exactly the kind of divergence that only
 * shows up once the real store is wired. Owner ids derived from API token names
 * are uuids too (see token-auth.ts), so dev and real use are shaped the same.
 */
export const DEFAULT_DEV_OWNER = '00000000-0000-4000-8000-000000000001';

export function devOwnerId(env: Env): string {
  return env.ROSTER_DEV_OWNER ?? DEFAULT_DEV_OWNER;
}

/**
 * Parse `ROSTER_DEV_SEED`. Entries name the env var holding the token rather
 * than inlining it, so a token is never duplicated across config and never
 * ends up in a variable whose name suggests it is safe to log.
 *
 * Falls back to seeding Linear from `LINEAR_API_KEY` when that is the only
 * thing set, so the common single-account case needs no extra config.
 */
export function parseSeedSpecs(env: Env): SeedSpec[] {
  const raw = env.ROSTER_DEV_SEED?.trim();
  if (raw) {
    return raw
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .map((entry) => {
        // Check the part COUNT, not just the first three: destructuring alone
        // silently discards a fourth field, so a stray colon in an env var name
        // would be dropped without complaint.
        const parts = entry.split(':').map((p) => p.trim());
        const [provider, alias, envVar] = parts;
        if (parts.length !== 3 || !provider || !alias || !envVar) {
          throw new Error(
            `Invalid ROSTER_DEV_SEED entry "${entry}" — expected "provider:alias:ENV_VAR"`,
          );
        }
        return { provider, alias, envVar };
      });
  }
  if (env.LINEAR_API_KEY) {
    return [
      { provider: 'linear', alias: env.ROSTER_DEV_ALIAS ?? 'business', envVar: 'LINEAR_API_KEY' },
    ];
  }
  return [];
}

/**
 * Stand-in for a provider's `identity()` hook, for accounts seeded in dev mode.
 *
 * Derived from the token so the identity rules still behave correctly in dev:
 * the same token seeded under two aliases collides (DuplicateAccountError), and
 * two different tokens are two different accounts. It is NOT the provider's real
 * account id — only the OAuth flow can supply that.
 */
export function devProviderAccountId(provider: string, token: string): string {
  const digest = createHash('sha256').update(`${provider}:${token}`).digest('hex');
  return `dev:${digest.slice(0, 16)}`;
}

export interface BuildOverrides {
  /**
   * Supplies the KMS client instead of dialling Google.
   *
   * Tests only — it is the only way to exercise the KMS path without cloud
   * credentials. Production passes nothing and gets the real connector, so this
   * seam cannot weaken a deployment: an override has to be handed in by the
   * caller, and the only caller in the running server passes none.
   */
  kmsConnector?: KmsConnector;
}

/**
 * Choose the key that protects every stored token.
 *
 * Exactly one of two, and never a guess between them:
 *
 *   ROSTER_MASTER_KEY  a 32-byte key in the environment. The default for a
 *                      self-hosted install. Stored tokens are encrypted, and a
 *                      stolen database is useless without this key — but the
 *                      key lives next to the service, so someone who takes BOTH
 *                      the database and the environment can read them.
 *   ROSTER_KMS_KEY     Google Cloud KMS. The key never reaches this process at
 *                      all, so taking the server's environment is not enough.
 *                      The wrapper only exists after a real wrap/unwrap round
 *                      trip succeeds (see @roster/vault), so a wrong key name
 *                      or a credential missing a permission fails STARTUP
 *                      rather than the first request that stores a token.
 *
 * Setting both is refused. Rows are wrapped by whichever one was in use when
 * they were written, and nothing on a row says which; a process holding both
 * would have to pick, and picking wrong reads as corrupted data.
 *
 * With a database and NEITHER, startup is refused too. The alternative is a key
 * generated per boot, which encrypts happily and makes every stored token
 * unreadable after the next restart — a failure that arrives a day late and
 * looks like every account disconnecting at once.
 */
async function chooseWrapper(
  env: Env,
  notes: string[],
  overrides: BuildOverrides,
): Promise<KeyWrapper> {
  const kmsKey = env.ROSTER_KMS_KEY?.trim();
  const masterKey = env.ROSTER_MASTER_KEY?.trim();

  if (kmsKey && masterKey) {
    throw new Error(
      'ROSTER_KMS_KEY and ROSTER_MASTER_KEY are both set. Stored tokens are protected ' +
        'by exactly one of them, and Roster will not guess which. Unset the one this ' +
        'deployment does not use. Refusing to start.',
    );
  }

  if (kmsKey) {
    const wrapper = await createGcpKmsKeyWrapper(
      { cryptoKeyName: kmsKey, credentialsJson: env.ROSTER_KMS_CREDENTIALS?.trim() },
      overrides.kmsConnector,
    );
    // A key version resource name is configuration, not a secret.
    notes.push(`Vault key: Google Cloud KMS — ${wrapper.keyVersion} (wrap/unwrap probe passed).`);
    return wrapper;
  }

  if (masterKey) {
    let wrapper: KeyWrapper;
    try {
      wrapper = new LocalKeyWrapper(masterKey);
    } catch {
      // The value is never echoed, and the wrapper's own message is replaced
      // because it does not know which variable it was handed.
      throw new Error(
        'ROSTER_MASTER_KEY is not a base64-encoded 32-byte key. Generate one with ' +
          '`openssl rand -base64 32`. Refusing to start.',
      );
    }
    notes.push('Vault key: master key from ROSTER_MASTER_KEY.');
    return wrapper;
  }

  if (env.DATABASE_URL?.trim()) {
    throw new Error(
      'DATABASE_URL is set but no vault key is configured. Tokens would be encrypted ' +
        'under a key that exists only until the next restart, and be unreadable after ' +
        'it. Set ROSTER_MASTER_KEY (generate one with `openssl rand -base64 32`, and ' +
        'keep it: losing it loses every stored token), or ROSTER_KMS_KEY for Google ' +
        'Cloud KMS. Refusing to start.',
    );
  }

  // In-memory store only, so nothing encrypted here outlives the process.
  notes.push('Vault key: generated for this run only (in-memory store, nothing is persisted).');
  return new LocalKeyWrapper(randomBytes(32).toString('base64'));
}

/**
 * Pick the account store. Postgres whenever DATABASE_URL is set — in dev too, so
 * the persistent path is the one actually exercised day to day. Otherwise dev
 * falls back to in-memory, and outside dev mode startup is refused.
 */
async function openStore(
  env: Env,
  notes: string[],
): Promise<{
  directory: AccountDirectory;
  clients: OAuthClientStore;
  passkeys: PasskeyStore;
  /**
   * The refresher's view of the same rows. Present only on the Postgres path:
   * on-demand refresh and the directory MUST read and write one set of rows, and
   * the in-memory doubles are two unrelated maps. Wiring those together would
   * produce a refresher that "succeeds" against data nothing else can see.
   */
  refreshStore?: AccountStore;
  close?: () => Promise<void>;
}> {
  const url = env.DATABASE_URL?.trim();

  if (url) {
    const {
      checkRlsPosture,
      checkSweepCapability,
      createDb,
      describeRlsPosture,
      PostgresAccountDirectory,
      PostgresAccountStore,
      PostgresOAuthClientStore,
      PostgresPasskeyStore,
    } = await import('@roster/db');
    const handle = openPool(createDb, url, 'DATABASE_URL');
    notes.push('Account store: Postgres (DATABASE_URL).');

    /**
     * The refresher's own connection, because refresh reads ACROSS tenants.
     *
     * `PostgresAccountDirectory` scopes every statement to one owner and belongs
     * on `roster_app`. `PostgresAccountStore` deliberately does not — sweeping
     * every tenant is what a refresher is — so under `roster_app` with RLS in
     * force its queries match no rows at all.
     *
     * Sharing one connection was invisible for as long as `DATABASE_URL`
     * connected as `postgres`, which bypasses RLS and therefore swept fine. The
     * moment that URL points at `roster_app` — the entire point of that role —
     * refresh stops working, and stops working QUIETLY: no row is a lease held
     * by somebody else, not an error.
     *
     * Falls back to the main handle when unset, which keeps every existing
     * deployment working and is correct whenever that role is exempt from RLS.
     * The check below is what stops the fallback being a trap.
     */
    const refresherUrl = env.ROSTER_REFRESHER_DATABASE_URL?.trim();
    const refreshHandle = refresherUrl
      ? openPool(createDb, refresherUrl, 'ROSTER_REFRESHER_DATABASE_URL')
      : handle;
    notes.push(
      refresherUrl
        ? 'Refresh store: separate connection (ROSTER_REFRESHER_DATABASE_URL).'
        : 'Refresh store: sharing DATABASE_URL (no ROSTER_REFRESHER_DATABASE_URL set).',
    );
    const closePools = async (): Promise<void> => {
      await handle.close();
      // Only when it is a second pool; closing the shared handle twice would
      // turn a clean shutdown into an error on the way out.
      if (refreshHandle !== handle) await refreshHandle.close();
    };
    /** Refuse the boot without leaving the pools open behind it. */
    const refuse = async (err: unknown): Promise<never> => {
      await closePools().catch(() => undefined);
      throw err;
    };
    // Asked of the database, never inferred from config: policies that exist but
    // are not evaluated look identical to ones that are, and that is exactly how
    // RLS sat inert here for weeks.
    //
    // A probe that cannot run only warns: a database that cannot answer will
    // fail the first real query anyway, with a better message than this one
    // could give. A verdict of "not enforced" refuses the boot
    // (refuseUnenforcedRls). As with the sweep check below, the try covers only
    // the probe, so the refusal cannot be caught and turned into a note.
    let posture: RlsPosture | undefined;
    try {
      posture = await checkRlsPosture(handle.db);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      notes.push(`Tenant isolation: could not determine RLS posture (${reason}).`);
    }
    if (posture) {
      notes.push(describeRlsPosture(posture));
      try {
        refuseUnenforcedRls(posture, env);
      } catch (err) {
        await refuse(err);
      }
    }
    /**
     * REFUSES THE BOOT when the refresh connection cannot sweep, as the posture
     * check above does when isolation is not enforced.
     *
     * Here the database does NOT fail the first real query: it returns zero
     * rows, the refresher reads that as a lease held elsewhere, and tokens
     * quietly go stale. There is no later error to defer to, so deferring means
     * never finding out.
     *
     * A probe that cannot run still only warns, which keeps the original concern
     * intact: this must not become a new way for the server to refuse to start.
     *
     * The try covers ONLY the probe, and the verdict is acted on after it. An
     * earlier version threw from inside the try and had the catch re-throw by
     * matching the message text — which meant rewording this error silently
     * downgraded the boot refusal to a note. A fail-closed check that fails open
     * when someone edits a string is not a check.
     */
    let sweep: Awaited<ReturnType<typeof checkSweepCapability>> | undefined;
    try {
      sweep = await checkSweepCapability(refreshHandle.db);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      notes.push(`Refresh sweep: could not determine capability (${reason}).`);
    }
    if (sweep && !sweep.canSweep) {
      await refuse(
        new Error(
          `Token refresh cannot work with this configuration: ${sweep.reason}. ` +
            `The refresh path reads across tenants and sets no owner, so under this role ` +
            `it matches no rows and every access token silently goes stale. ` +
            `Set ROSTER_REFRESHER_DATABASE_URL to a connection using the roster_refresher ` +
            `role (see docs/configuration.md, "Database roles").`,
        ),
      );
    }
    if (sweep) notes.push(`Refresh sweep: permitted for role "${sweep.role}".`);

    return {
      directory: new PostgresAccountDirectory(handle.db),
      clients: new PostgresOAuthClientStore(handle.db),
      passkeys: new PostgresPasskeyStore(handle.db),
      refreshStore: new PostgresAccountStore(refreshHandle.db),
      close: closePools,
    };
  }
  if (isDevMode(env)) {
    // The dev store lives in @roster/testkit. The release bundle still contains
    // it (esbuild bundles a string-literal dynamic import), so what keeps it out
    // of production is the refusal of dev mode with NODE_ENV=production in
    // auth-config.ts, not this import.
    const { InMemoryAccountDirectory } = await import('@roster/testkit');
    const { InMemoryOAuthClientStore, InMemoryPasskeyStore } = await import('@roster/db');
    notes.push('Account store: in-memory (no DATABASE_URL — accounts vanish on restart).');
    // NOTE: an in-memory client store re-registers with the provider on every
    // boot, stranding an orphan client each time. Acceptable only because this
    // branch is dev-without-a-database; with DATABASE_URL the registration
    // persists.
    return {
      directory: new InMemoryAccountDirectory(),
      clients: new InMemoryOAuthClientStore(),
      passkeys: new InMemoryPasskeyStore(),
    };
  }
  // Outside dev mode there is no store without a database, and a gateway with
  // no store can connect nothing and call nothing. It would still start, pass
  // its health check and answer every tool call with an error — so it does not
  // start.
  throw new Error(
    'DATABASE_URL is not set. Roster keeps connected accounts in Postgres and ' +
      'cannot run without it. Set DATABASE_URL (see .env.example). Refusing to start.',
  );
}

export async function buildDeps(
  env: Env = process.env,
  overrides: BuildOverrides = {},
): Promise<BuildResult> {
  const notes: string[] = [];

  const registry = new ConnectorRegistry();

  // Connectors that exist but are off here. The startup log says so to whoever
  // runs Roster; this list says so to the person who asks their assistant to
  // connect one, who never sees that log.
  const notEnabled: NotEnabledConnector[] = [];
  const needsAnApp = (def: { id: string; displayName: string }): void => {
    const prefix = envPrefixFor(def.id);
    notes.push(
      `${def.displayName} connector not registered: set ${prefix}CLIENT_ID and ` +
        `${prefix}CLIENT_SECRET to enable it.`,
    );
    notEnabled.push({
      id: def.id,
      displayName: def.displayName,
      setup:
        `It needs an app that whoever runs this Roster creates with ${def.displayName} first: ` +
        `set ${prefix}CLIENT_ID and ${prefix}CLIENT_SECRET, then restart Roster. ` +
        `docs/connectors.md has the steps.`,
    });
  };

  // Linear, Cloudflare, Craft, Notion, ClickUp and Stacklist need no setup: their servers register
  // Roster as a client themselves (RFC 7591), so they are always on. A connector
  // that declares `clientRegistration: 'static'` (Gmail) needs a hand-made OAuth
  // client, and `readStaticClients` refuses to boot without one — so registering
  // it unconditionally would stop every gateway that runs Linear alone, in
  // exchange for a connector that cannot serve real users until Google's
  // restricted-scope verification completes. Presence of either variable still
  // means "configured", so a half-set pair fails loudly.
  for (const def of BUNDLED_CONNECTORS) {
    if (def.clientRegistration === 'static') {
      if (isStaticClientConfigured(env, def.id)) registry.register(def);
      else needsAnApp(def);
    } else {
      registry.register(def);
    }
  }

  // Teach redaction every registered provider's token shape BEFORE anything can
  // log. Without this the patterns are whatever redaction happens to ship with,
  // and a connector's tokens pass through untouched — the Linear case.
  for (const def of registry.list()) {
    // No conditional skip: a connector without patterns must not reach here at
    // all (the registry refuses it), and quietly skipping one would recreate
    // exactly the silent gap this whole change exists to close.
    for (const pattern of def.secretPatterns ?? []) registerSecretPattern(pattern);
  }

  // Before the store, deliberately: a vault key that does not work should stop
  // the boot before a database connection is opened.
  const wrapper = await chooseWrapper(env, notes, overrides);

  const { directory, clients, passkeys, refreshStore, close } = await openStore(env, notes);

  const connect = new ConnectService({ directory, wrapper });
  const upstream = new UpstreamDispatcher();

  // This value is REGISTERED WITH THE PROVIDER as Roster's OAuth callback, so a
  // server that knows its own public URL has no business guessing loopback: it
  // would boot, the catalog would look correct, and connecting an account would
  // then fail in a way that reads as a provider problem. Loopback is the
  // default only when no URL was given at all, which is a laptop install.
  const publicUrl = publicBaseUrl(env);
  if (env.ROSTER_PUBLIC_URL?.trim() && !publicUrl) {
    throw new Error(
      'ROSTER_PUBLIC_URL is not a valid http(s) URL. It is the address providers ' +
        'send people back to after they approve a connection, so it cannot be guessed.',
    );
  }
  const baseUrl = publicUrl ?? `http://127.0.0.1:${readPort(env)}`;
  // Read BEFORE the flow is built, so a connector that needs hand-registered
  // credentials and has none fails the boot rather than the first user's
  // connect attempt. Throws MissingClientCredentialsError naming the exact
  // variables (see static-clients.ts).
  const needsStaticClient = registry
    .list()
    .filter((d) => d.clientRegistration === 'static')
    .map((d) => d.id);
  const staticClients = readStaticClients(env, needsStaticClient);
  if (staticClients.size > 0) {
    // Ids only. The secret is registered with redaction at read time and must
    // never appear in a startup note, which is returned to callers and logged.
    notes.push(`Static OAuth clients configured: ${[...staticClients.keys()].join(', ')}.`);
  }

  const connectFlow = new ConnectFlow({
    registry,
    clients,
    pending: new PendingAuthorizationStore(systemClock),
    connect,
    upstream,
    clock: systemClock,
    baseUrl,
    staticClients,
  });
  notes.push(`Connect callback: ${baseUrl}/connect/<provider>/callback`);

  // The connect flow supplies the revocation target: it owns discovery and the
  // dynamic client registration, which are exactly the two things a revocation
  // needs (endpoint + client_id).
  const revoker = new RevokeService(registry, upstream, fetch, (provider) =>
    connectFlow.revocationTargetFor(provider),
  );

  // On-demand refresh. Built after the connect flow because it needs
  // the same discovery + registration pair, for the same reason: the endpoint
  // that issued a token is the only one that can refresh it.
  const accounts = new AccountService({
    directory,
    wrapper,
    clock: systemClock,
    onDemandRefresh: refreshStore
      ? new OnDemandRefresher({
          store: refreshStore,
          directory,
          providers: oauthProviders(registry.ids(), connectFlow),
          wrapper,
          clock: systemClock,
          safetyMarginMs: DEFAULT_REFRESH_SAFETY_MARGIN_MS,
        }).run
      : undefined,
  });

  if (refreshStore) {
    notes.push('Token refresh: on-demand, single-flight (expiring tokens self-heal).');
  } else {
    // Worth saying out loud. Without a refresh path an OAuth account works
    // until its access token expires and then fails permanently — which is
    // precisely the bug this wiring exists to end, so its absence should never
    // again be something you have to infer from the config.
    notes.push(
      'Token refresh: DISABLED (no Postgres store) — OAuth accounts will stop ' +
        'working when their access token expires.',
    );
  }

  // Volume control sits alongside the write gate: the gate stops one unintended
  // write, this stops a thousand legitimate-looking reads.
  // One limiter for every tool, so a person's budget is one budget: Roster's
  // own account tools draw on it too (server.ts).
  const rateLimiter = new RateLimiter();
  const router = new ConnectorRouter(registry, accounts, upstream, rateLimiter);

  // Seeding is a dev affordance: never pre-load accounts from env in production,
  // whatever store is behind it.
  if (isDevMode(env)) {
    notes.push(`Dev mode: owner "${devOwnerId(env)}".`);
    notes.push(...(await seedDevAccounts(connect, env)));
  }

  return {
    deps: { router, accounts, connectFlow, revoker, notEnabled, rateLimiter, passkeys },
    notes,
    close,
  };
}

/**
 * One refresh client per registered connector, keyed the way the refresher looks
 * them up (by the account's `provider` column).
 *
 * Built for every connector rather than only the ones known to expire: a
 * connector that turns out to have been mis-declared — which is exactly what
 * happened to Linear — then still has a working refresh path waiting for it.
 */
function oauthProviders(
  providerIds: string[],
  connectFlow: ConnectFlow,
): Map<string, ProviderClient> {
  return new Map(
    providerIds.map((id) => [
      id,
      new OAuthProviderClient(id, {
        targetFor: (p) => connectFlow.refreshTargetFor(p),
        clock: systemClock,
      }),
    ]),
  );
}

/** Pre-load dev accounts from env so a real token can be used without OAuth. */
async function seedDevAccounts(connect: ConnectService, env: Env): Promise<string[]> {
  const notes: string[] = [];
  const specs = parseSeedSpecs(env);

  if (specs.length === 0) {
    notes.push('No dev accounts seeded (set ROSTER_DEV_SEED or LINEAR_API_KEY).');
    return notes;
  }

  for (const spec of specs) {
    const token = env[spec.envVar]?.trim();
    if (!token) {
      notes.push(`Skipped seed ${spec.provider}:${spec.alias} — ${spec.envVar} is not set.`);
      continue;
    }
    try {
      await connect.connect({
        ownerId: devOwnerId(env),
        provider: spec.provider,
        alias: spec.alias,
        token: {
          providerAccountId: devProviderAccountId(spec.provider, token),
          accountEmail: null,
          scopes: [],
          accessToken: token,
          refreshToken: null,
          // Linear access tokens do not expire; a seeded token is never refreshed.
          accessExpiresAt: null,
        },
      });
      // Names the env var, never the value.
      notes.push(`Seeded ${spec.provider} account "${spec.alias}" from ${spec.envVar}.`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Redact here, not only at the log boundary. `notes` is a returned value,
      // so a downstream message that embedded a token would otherwise reach
      // whoever reads it next, logged or not.
      notes.push(redactSecrets(`Failed to seed ${spec.provider}:${spec.alias} — ${message}`));
    }
  }
  return notes;
}

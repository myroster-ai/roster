/**
 * HTTP host for the Roster edge (session-bound Streamable HTTP).
 *   POST   /mcp     — MCP endpoint (auth-gated, owner-scoped)
 *   GET    /mcp     — server→client stream for an established session
 *   DELETE /mcp     — end a session
 *   GET    /healthz — liveness
 *   GET    /favicon.ico, /icon*.{svg,png} — brand assets (public, see brand.ts)
 *   the sign-in page and endpoints, when sign-in is on (see sign-in-routes.ts)
 *
 * The dependency graph (connector router + account service) is built ONCE at
 * startup by `buildDeps`; each SESSION gets an MCP server bound to the caller's
 * verified owner id, so the deps stay owner-agnostic and the per-session server
 * is what enforces tenancy.
 *
 * This was per-REQUEST until the write gate needed to ask the human: a server
 * that is discarded after each response can never send a request of its own.
 * See mcp-sessions.ts for the full account.
 */

import { resolve } from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { localhostHostValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { redactSecrets } from '@roster/redaction';
import { createRosterServer, type RosterServerDeps } from './server.js';
import { UnauthenticatedError, wwwAuthenticate, type OwnerResolver } from './auth.js';
import { buildAuthSetup } from './auth-config.js';
import { buildDeps, isDevMode, readPort, type GatewayDeps } from './deps.js';
import { createConnectRouter } from './connect-routes.js';
import { createSignInRouter } from './sign-in-routes.js';
import type { BrowserSignIn } from './sign-in.js';
import { createApprovalRouter } from './approval-routes.js';
import type { WriteApprovals } from './write-approvals.js';
import type { ApproverPasskeys } from './passkeys.js';
import { createPasskeyRouter } from './passkey-routes.js';
import { brandIdentity, createBrandRouter, type ServerIdentity } from './brand.js';
import { McpSessionRegistry, sessionErrorResponse, sessionIdOf } from './mcp-sessions.js';
import { WORKSPACE_ROOT } from './paths.js';

function log(msg: string): void {
  // Redact defensively: nothing token-shaped may ever reach the logs.
  // eslint-disable-next-line no-console
  console.log(redactSecrets(msg));
}

/**
 * A log writer that prints each distinct line at most once per window, and says
 * how many it held back the next time it prints it.
 *
 * For lines a stranger can cause at will: a refused token is one per request,
 * and without this anyone could fill the log (and the disk under it) by
 * sending bad tokens. The first one is still printed at once.
 */
export function throttleLines(
  write: (line: string) => void,
  windowMs = 60_000,
  now: () => number = Date.now,
): (line: string) => void {
  const recent = new Map<string, { until: number; held: number }>();
  return (line) => {
    const t = now();
    // Forget lines whose window has passed, so the map holds only those seen
    // in the last window, whatever text a caller puts in them.
    if (recent.size > 100) {
      for (const [key, value] of recent) if (value.until <= t) recent.delete(key);
    }
    const entry = recent.get(line);
    if (entry && t < entry.until) {
      entry.held += 1;
      return;
    }
    recent.set(line, { until: t + windowMs, held: 0 });
    write(entry?.held ? `${line} (and ${entry.held} more since it was last logged)` : line);
  };
}

/**
 * The listener for a rejected promise nothing handled. One stray rejection must
 * not end the process: every pending approval and passkey challenge lives in its
 * memory. It is logged, redacted, and the server carries on. An exception that
 * is thrown, not rejected, still ends it.
 */
export function logUnhandledRejection(write: (line: string) => void): (reason: unknown) => void {
  return (reason) => {
    // The stack says where it came from; the image keeps source maps for it.
    const text =
      reason instanceof Error
        ? (reason.stack ?? `${reason.name}: ${reason.message}`)
        : String(reason).slice(0, 2000);
    write(`unhandled rejection (${redactSecrets(text)})`);
  };
}

/**
 * Headers for every response. `nosniff` stops a browser reading a JSON answer
 * as a page or a script. HSTS tells it to use https for this host from now on;
 * a browser ignores it on plain http, and dev mode (this machine only) leaves
 * it out, so a developer's localhost is not pinned to https.
 */
function securityHeaders(hsts: boolean) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (hsts) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    next();
  };
}

/**
 * Load `.env.local` in dev so a provider token can be supplied without exporting
 * it into the shell (and thus into shell history). A missing file is not an
 * error. Never called outside dev mode — production config comes from the
 * environment.
 *
 * NOTE: `process.loadEnvFile` does not override variables already present in the
 * environment, and this runs after the process has started — so anything that
 * must be read BEFORE this point (see SHELL_ONLY_VARS) cannot be set from the
 * file. `.env.example` documents that split.
 */
function loadDevEnv(): void {
  if (process.env.ROSTER_ALLOW_DEV_OWNER !== '1') return;
  // Checked in order, first hit wins: an explicit file in cwd beats the
  // monorepo-wide one, which is where a shared .env.local naturally lives
  // (`pnpm --filter` runs with cwd set to the package, not the root).
  const candidates = [resolve(process.cwd(), '.env.local'), resolve(WORKSPACE_ROOT, '.env.local')];
  for (const path of new Set(candidates)) {
    try {
      process.loadEnvFile(path);
      log(`Loaded ${path}`);
      return;
    } catch {
      // Missing or unreadable — try the next candidate.
    }
  }
}

/**
 * Handle one MCP request.
 *
 * Every request authenticates on its own. The session id says only WHICH
 * conversation this is, never who the caller is — so `initialize` opens a
 * session pinned to the resolved owner, and each later request must both
 * present that session and independently re-resolve to the same owner.
 */
async function handleMcp(
  req: Request,
  res: Response,
  resolver: OwnerResolver,
  deps: RosterServerDeps,
  sessions: McpSessionRegistry,
  identity: ServerIdentity,
  resourceMetadataUrl?: string,
): Promise<void> {
  let ownerId: string;
  try {
    ownerId = await resolver.resolve(req.headers as Record<string, string | undefined>);
  } catch (err) {
    if (err instanceof UnauthenticatedError) {
      res
        .status(401)
        .set('WWW-Authenticate', wwwAuthenticate(err.challenge, resourceMetadataUrl))
        .json({ error: 'unauthenticated' });
      return;
    }
    throw err;
  }

  const sessionId = sessionIdOf(req);
  if (!sessionId && isInitializeRequest(req.body)) {
    const transport = sessions.create(ownerId, () =>
      createRosterServer({ ownerId }, deps, identity),
    );
    await transport.handleRequest(req, res, req.body);
    return;
  }

  if (!sessionId) {
    res.status(400).json({
      error: 'missing_session',
      message: 'Send `initialize` first, then echo the Mcp-Session-Id header on later requests.',
    });
    return;
  }

  let transport;
  try {
    transport = sessions.resolve(sessionId, ownerId);
  } catch (err) {
    if (sessionErrorResponse(err, res)) return;
    throw err;
  }
  await transport.handleRequest(req, res, req.body);
}

export interface AppOptions {
  resolver: OwnerResolver;
  deps: GatewayDeps;
  sessions?: McpSessionRegistry;
  /**
   * Browser sign-in, when it is switched on. It must be the same instance the
   * resolver checks tokens with, which is why both come from `buildAuthSetup`.
   */
  signIn?: BrowserSignIn;
  /** The approval page, which comes with sign-in (see write-approvals.ts). */
  approvals?: WriteApprovals;
  /**
   * Passkeys that approve changes (passkeys.ts). Required with `approvals`
   * whenever `deps.passkeys` can hold one, so a person with a passkey is
   * never shown the token form.
   */
  passkeys?: ApproverPasskeys;
  /**
   * Display metadata advertised to MCP clients. Defaults to empty so tests and
   * embedders get the bare protocol surface without a public URL configured.
   */
  identity?: ServerIdentity;
  /**
   * Answer only requests addressed to this machine by name (localhost,
   * 127.0.0.1, [::1]). Set in dev mode, where no token is asked for: without
   * it, a web page could reach the server through DNS rebinding and act as the
   * developer.
   */
  localOnly?: boolean;
}

/**
 * Build the express app.
 *
 * Exported so tests can drive the REAL HTTP path. That matters more than it
 * looks: the write gate's first version passed 173 tests against an in-memory
 * server and still refused every write in production, because the defect lived
 * in this layer — the transport — and nothing tested reached it.
 */
export function createApp(opts: AppOptions): {
  app: express.Express;
  sessions: McpSessionRegistry;
} {
  const { resolver, signIn, approvals, passkeys } = opts;
  if (approvals && opts.deps.passkeys && !passkeys) {
    // A wiring mistake, and one that would quietly let a token approve the
    // changes of someone who registered a passkey. Better not to start.
    throw new Error('Roster has an approval page and a passkey store but no passkey service.');
  }
  // The sessions' servers hand changes to the approval page; the page runs them.
  const deps: RosterServerDeps = approvals ? { ...opts.deps, approvals } : opts.deps;
  const sessions = opts.sessions ?? new McpSessionRegistry();
  const identity = opts.identity ?? {};

  const app = express();
  // Express names itself in an `X-Powered-By` header on every response. It
  // helps nobody who is entitled to know and saves a scanner one guess.
  app.disable('x-powered-by');
  app.use(securityHeaders(!opts.localOnly));
  if (opts.localOnly) app.use(localhostHostValidation());
  app.use(express.json());
  app.get('/healthz', (_req, res) => res.json({ ok: true, service: 'roster' }));
  // Icons, unauthenticated and owner-agnostic. Mounted ahead of the auth-gated
  // routes so a client can fetch the mark before it has credentials — see brand.ts.
  app.use(createBrandRouter());
  // Browser-facing consent flow. Mounted only when a store exists, since there
  // is nowhere to put a connected account otherwise.
  if (deps.connectFlow) app.use(createConnectRouter(deps.connectFlow, resolver));
  // How an app with no credentials gets some. Mounted at the root, where the
  // well-known addresses have to be, and ahead of the routes that need them.
  if (signIn) app.use(createSignInRouter(signIn));
  if (approvals) app.use(createApprovalRouter(approvals, passkeys, log));
  if (passkeys) {
    const { accounts } = opts.deps;
    // The add page lists them: trusted accounts keep making their own changes
    // without asking, passkey or not.
    const trusted = async (ownerId: string): Promise<string[]> =>
      accounts
        ? (await accounts.listAccounts(ownerId))
            .filter((a) => a.writeMode === 'trusted')
            .map((a) => `${a.provider} ${a.alias}`)
        : [];
    app.use(createPasskeyRouter(passkeys, log, trusted));
  }

  // GET and DELETE matter now that sessions exist: GET carries the
  // server→client stream an elicitation may travel on, and DELETE lets a client
  // end its session instead of waiting for the idle sweep.
  const mcp = (req: Request, res: Response): void => {
    handleMcp(req, res, resolver, deps, sessions, identity, signIn?.resourceMetadataUrl).catch(
      (err: unknown) => {
        // The reason goes to the log, redacted; the caller gets the same answer
        // as any other server error, with nothing of Roster's insides in it.
        // Unlike the final error handler below, the reason IS logged: it comes
        // from Roster's own code (owner lookup, sessions, the database), not
        // from parsing a stranger's body, and without it an operator cannot
        // tell a database outage from a bug.
        const reason = err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error';
        log(`mcp: a request failed (${reason})`);
        if (!res.headersSent) res.status(500).json({ error: 'server_error' });
      },
    );
  };
  app.post('/mcp', mcp);
  app.get('/mcp', mcp);
  app.delete('/mcp', mcp);

  // Last: an error a route passed on, most often a body that could not be
  // parsed. Express's own handler answers with an HTML page that carries a
  // stack trace and the install path, and prints the error to stderr without
  // redaction, including a few characters of the body. A stranger can send
  // such a body to any address that takes one, so none of that is shown here.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const { status, type } = describeError(err);
    if (status >= 500) log(`http: a request failed (${type})`);
    res.status(status).json({ error: status >= 500 ? 'server_error' : 'invalid_request' });
  });

  return { app, sessions };
}

/** The status an error asks for (400-599, else 500), and its kind for the log. */
function describeError(err: unknown): { status: number; type: string } {
  const fields = (typeof err === 'object' && err !== null ? err : {}) as Record<string, unknown>;
  const asked = fields.status ?? fields.statusCode;
  const status = typeof asked === 'number' && asked >= 400 && asked < 600 ? asked : 500;
  // body-parser names its failures (`entity.parse.failed`, `entity.too.large`).
  // The message is not logged: it can quote the body.
  const type =
    typeof fields.type === 'string' && /^[a-z.]{1,40}$/.test(fields.type)
      ? fields.type
      : 'unexpected error';
  return { status, type };
}

/**
 * Start the gateway and return once it is listening for shutdown signals.
 *
 * Called by `roster serve` (cli.ts). Nothing in this module runs on import, so
 * a test can import `createApp` without booting a server, opening a database
 * pool or binding a port.
 *
 * A rejected start (for example a refused configuration) is the caller's to
 * report: cli.ts prints it through redaction and exits non-zero.
 */
/** How long open requests get to finish on shutdown before they are cut. */
const SHUTDOWN_GRACE_MS = 5_000;

export async function startServer(): Promise<void> {
  loadDevEnv();
  process.on('unhandledRejection', logUnhandledRejection(log));
  const rejectedTokenLog = throttleLines(log);

  // Read AFTER loadDevEnv so a PORT in .env.local is honoured. Reading it at
  // module scope silently ignored the file.
  const port = readPort(process.env);

  // Authentication is decided BEFORE the dependency graph is built, and throws
  // rather than degrades. Deliberately first: if this process must not run at
  // all, it should say so before opening a database pool or dialling KMS — and
  // before it can answer a single request.
  const {
    resolver,
    signIn,
    approvals,
    makePasskeys,
    notes: authNotes,
  } = buildAuthSetup(process.env, {
    // A refused token is worth a log line: it is the only signal distinguishing
    // "nobody is using this" from "everybody is being rejected for one fixable
    // reason". The reason never includes the token.
    // Throttled: anyone can send a bad token, as often as they like.
    onReject: (reason) => rejectedTokenLog(`auth: rejected token (${reason})`),
    onSignInEvent: log,
  });

  const { deps, notes, close } = await buildDeps(process.env);
  const passkeys = makePasskeys && deps.passkeys ? makePasskeys(deps.passkeys) : undefined;
  for (const note of notes) log(note);
  for (const note of authNotes) log(note);

  const { identity, note: brandNote } = brandIdentity(process.env);
  log(brandNote);

  // Dev mode asks for no token, so it listens on this machine only and answers
  // only requests addressed to it by name. Everything else listens on every
  // interface, as a container must; compose publishes the port on 127.0.0.1.
  const localOnly = isDevMode(process.env);
  const { app, sessions } = createApp({
    resolver,
    deps,
    identity,
    signIn,
    approvals,
    passkeys,
    localOnly,
  });
  const server = localOnly
    ? app.listen(port, '127.0.0.1', () =>
        log(`Roster gateway listening on 127.0.0.1:${port} (dev mode: this machine only)`),
      )
    : app.listen(port, () => log(`Roster gateway listening on :${port}`));

  // Without this the DB pool handle buildDeps returns is never used: the process
  // dies with connections still checked out, which a pooler counts against the
  // connection limit until it times them out.
  let shuttingDown = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (shuttingDown) return; // a second ^C should not race the first
      shuttingDown = true;
      log(`${signal} — shutting down`);
      void (async () => {
        // Stop accepting first, then end the sessions. Their open streams (the
        // GET /mcp a client keeps open) are requests still waiting for a
        // response, and `server.close` waits for every one of them: closing the
        // sessions only after it returned meant it never returned, and Docker's
        // SIGKILL ended the process with the pool still open.
        const closed = new Promise<void>((done) => server.close(() => done()));
        try {
          await sessions.closeAll();
        } catch (err) {
          log(`error closing sessions: ${err instanceof Error ? err.message : String(err)}`);
        }
        // Whatever is still open after a short grace is cut, inside Docker's
        // default ten seconds between SIGTERM and SIGKILL.
        const grace = setTimeout(() => server.closeAllConnections(), SHUTDOWN_GRACE_MS);
        await closed;
        clearTimeout(grace);
        try {
          await close?.();
        } catch (err) {
          log(`error closing store: ${err instanceof Error ? err.message : String(err)}`);
        }
        process.exit(0);
      })();
    });
  }
}

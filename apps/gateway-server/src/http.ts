/**
 * HTTP host for the Roster edge (session-bound Streamable HTTP).
 *   POST   /mcp     — MCP endpoint (auth-gated, owner-scoped)
 *   GET    /mcp     — server→client stream for an established session
 *   DELETE /mcp     — end a session
 *   GET    /healthz — liveness
 *   GET    /favicon.ico, /icon*.{svg,png} — brand assets (public, see brand.ts)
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
import express, { type Request, type Response } from 'express';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { redactSecrets } from '@roster/redaction';
import { createRosterServer } from './server.js';
import { UnauthenticatedError, wwwAuthenticate, type OwnerResolver } from './auth.js';
import { buildAuthSetup } from './auth-config.js';
import { buildDeps, readPort, type GatewayDeps } from './deps.js';
import { createConnectRouter } from './connect-routes.js';
import { brandIdentity, createBrandRouter, type ServerIdentity } from './brand.js';
import { McpSessionRegistry, sessionErrorResponse, sessionIdOf } from './mcp-sessions.js';
import { WORKSPACE_ROOT } from './paths.js';

function log(msg: string): void {
  // Redact defensively: nothing token-shaped may ever reach the logs.
  // eslint-disable-next-line no-console
  console.log(redactSecrets(msg));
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
  deps: GatewayDeps,
  sessions: McpSessionRegistry,
  identity: ServerIdentity,
): Promise<void> {
  let ownerId: string;
  try {
    ownerId = await resolver.resolve(req.headers as Record<string, string | undefined>);
  } catch (err) {
    if (err instanceof UnauthenticatedError) {
      res
        .status(401)
        .set('WWW-Authenticate', wwwAuthenticate(err.challenge))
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
   * Display metadata advertised to MCP clients. Defaults to empty so tests and
   * embedders get the bare protocol surface without a public URL configured.
   */
  identity?: ServerIdentity;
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
  const { resolver, deps } = opts;
  const sessions = opts.sessions ?? new McpSessionRegistry();
  const identity = opts.identity ?? {};

  const app = express();
  app.use(express.json());
  app.get('/healthz', (_req, res) => res.json({ ok: true, service: 'roster' }));
  // Icons, unauthenticated and owner-agnostic. Mounted ahead of the auth-gated
  // routes so a client can fetch the mark before it has credentials — see brand.ts.
  app.use(createBrandRouter());
  // Browser-facing consent flow. Mounted only when a store exists, since there
  // is nowhere to put a connected account otherwise.
  if (deps.connectFlow) app.use(createConnectRouter(deps.connectFlow, resolver));

  // GET and DELETE matter now that sessions exist: GET carries the
  // server→client stream an elicitation may travel on, and DELETE lets a client
  // end its session instead of waiting for the idle sweep.
  const mcp = (req: Request, res: Response): void => {
    handleMcp(req, res, resolver, deps, sessions, identity).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : 'internal error';
      if (!res.headersSent) res.status(500).json({ error: redactSecrets(message) });
    });
  };
  app.post('/mcp', mcp);
  app.get('/mcp', mcp);
  app.delete('/mcp', mcp);

  return { app, sessions };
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
export async function startServer(): Promise<void> {
  loadDevEnv();

  // Read AFTER loadDevEnv so a PORT in .env.local is honoured. Reading it at
  // module scope silently ignored the file.
  const port = readPort(process.env);

  // Authentication is decided BEFORE the dependency graph is built, and throws
  // rather than degrades. Deliberately first: if this process must not run at
  // all, it should say so before opening a database pool or dialling KMS — and
  // before it can answer a single request.
  const { resolver, notes: authNotes } = buildAuthSetup(process.env, {
    // A refused token is worth a log line: it is the only signal distinguishing
    // "nobody is using this" from "everybody is being rejected for one fixable
    // reason". The reason never includes the token.
    onReject: (reason) => log(`auth: rejected token (${reason})`),
  });

  const { deps, notes, close } = await buildDeps(process.env);
  for (const note of notes) log(note);
  for (const note of authNotes) log(note);

  const { identity, note: brandNote } = brandIdentity(process.env);
  log(brandNote);

  const { app, sessions } = createApp({ resolver, deps, identity });
  const server = app.listen(port, () => log(`Roster gateway listening on :${port}`));

  // Without this the DB pool handle buildDeps returns is never used: the process
  // dies with connections still checked out, which a pooler counts against the
  // connection limit until it times them out.
  let shuttingDown = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (shuttingDown) return; // a second ^C should not race the first
      shuttingDown = true;
      log(`${signal} — shutting down`);
      server.close(() => {
        void (async () => {
          try {
            // Sessions hold open SSE streams; dropping them first means the
            // store close below is not racing live requests.
            await sessions.closeAll();
            await close?.();
          } catch (err) {
            log(`error closing store: ${err instanceof Error ? err.message : String(err)}`);
          }
          process.exit(0);
        })();
      });
    });
  }
}

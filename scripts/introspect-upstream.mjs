#!/usr/bin/env node
/**
 * Read a remote MCP server's REAL tool surface, and draft the connector from it.
 *
 * This exists because guessing upstream tool names has already cost this repo
 * once: the Linear connector shipped with `create_issue` / `create_comment`,
 * which do not exist — Linear's writes are upserts named `save_issue` /
 * `save_comment`. Nothing but a live probe caught it, and
 * `verify-linear-upstream.mjs` was written afterwards to keep it caught.
 *
 * That script validates ONE connector against its provider. This one is the
 * step before: point it at any MCP endpoint with a token and it prints the
 * exact names, descriptions and input schemas, plus a `tools:` array ready to
 * paste into a connector definition. The guess is removed rather than checked.
 *
 * Worth knowing before you reach for it: Google's Gmail MCP answers `tools/list`
 * WITHOUT authentication, so its surface can be read with no account at all.
 * Slack, Notion and Atlassian all refuse — verified 2026-08-08 — so those need
 * a real token, which in turn needs a real account on that provider.
 *
 *   UPSTREAM=https://mcp.notion.com/mcp TOKEN=… node scripts/introspect-upstream.mjs
 *   UPSTREAM=https://mcp.cloudflare.com/mcp TOKEN=… node scripts/introspect-upstream.mjs
 *
 * Optional:
 *   EXPECT=save_issue,save_comment   fail unless every name is present
 *   PREFIX=notion_                   strip when suggesting Roster-facing names
 *   FIXTURE=packages/connectors/x/test/fixtures/upstream-tools.json NAME=Linear
 *                                    also write the connector's test fixture:
 *                                    names, argument names, required arguments
 *                                    and readOnly, no descriptions (CONTRIBUTING).
 *                                    NAME is the provider, for the file's note.
 *                                    Formatted as `pnpm check` expects.
 *
 * Prints no token and no message content — only tool metadata, which is public
 * API surface. Stores nothing unless FIXTURE is set, and then tool metadata only.
 */

const UPSTREAM = process.env.UPSTREAM;
const TOKEN = process.env.TOKEN;
const EXPECT = (process.env.EXPECT ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const PREFIX = process.env.PREFIX ?? '';
const FIXTURE = process.env.FIXTURE;
const NAME = process.env.NAME;

if (!UPSTREAM) {
  console.error('Set UPSTREAM to the MCP endpoint, e.g. https://mcp.notion.com/mcp');
  process.exit(1);
}
if (FIXTURE && !NAME) {
  console.error('Set NAME to the provider (e.g. Linear) with FIXTURE, for the fixture note.');
  process.exit(1);
}

/** Shared by requests and notifications; the session id only once one is issued. */
function mcpHeaders(sessionId) {
  return {
    ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': '2025-06-18',
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
  };
}

/** Streamable HTTP replies with either JSON or an SSE frame; accept both. */
async function rpc(method, params, sessionId) {
  const res = await fetch(UPSTREAM, {
    method: 'POST',
    headers: mcpHeaders(sessionId),
    body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
    signal: AbortSignal.timeout(20_000),
  });

  const text = await res.text();
  let json = null;
  if (text.trim().startsWith('{')) {
    json = JSON.parse(text);
  } else {
    const line = text
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .pop();
    if (line) json = JSON.parse(line.slice(5).trim());
  }
  return { status: res.status, sessionId: res.headers.get('mcp-session-id'), json, raw: text };
}

/**
 * A notification carries no `id` and returns no result — the server acknowledges
 * with 202 and an empty body. Nothing to parse, so nothing is read back.
 */
async function notify(method, params, sessionId) {
  await fetch(UPSTREAM, {
    method: 'POST',
    headers: mcpHeaders(sessionId),
    body: JSON.stringify({ jsonrpc: '2.0', method, params }),
    signal: AbortSignal.timeout(20_000),
  });
}

console.log(`\nIntrospecting ${UPSTREAM}${TOKEN ? ' with a bearer token' : ' UNAUTHENTICATED'}\n`);

const init = await rpc('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'roster-introspect', version: '0.0.0' },
});

if (init.status === 401 || init.status === 403 || init.json?.error) {
  console.log(`[BLOCKED] ${init.status} — ${init.json?.error?.message ?? 'rejected'}`);
  if (!TOKEN) {
    console.log('\nThis server requires authentication to enumerate its tools.');
    console.log('Supply TOKEN=<an access token for a real account on that provider>.');
  } else {
    console.log('\nThe token was rejected. Check it has not expired and carries the');
    console.log('scopes the server needs.');
  }
  process.exit(1);
}

const sessionId = init.sessionId;
console.log(`server: ${init.json?.result?.serverInfo?.name ?? '(unnamed)'}`);
console.log(`protocol: ${init.json?.result?.protocolVersion ?? '(unstated)'}\n`);

// REQUIRED by the lifecycle spec before normal operations begin. Every server
// probed so far — Linear, Gmail, Slack, Notion, Atlassian — answers `tools/list`
// without it, which is precisely what makes omitting it a trap: a stricter server
// refuses instead, and the refusal arrives below as "the server returned no
// tools", a sentence about the provider when the fault is ours.
await notify('notifications/initialized', undefined, sessionId);

const listed = await rpc('tools/list', {}, sessionId);
const tools = listed.json?.result?.tools ?? [];

if (tools.length === 0) {
  console.log('[FAIL] the server returned no tools.');
  console.log(listed.raw.slice(0, 400));
  process.exit(1);
}

if (FIXTURE) {
  // The shape every connector's test reads. A tool the provider does not
  // label is recorded as not read-only, so it cannot pass as a read.
  const { writeFileSync } = await import('node:fs');
  const prettier = await import('prettier');
  const entries = [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => [
      t.name,
      {
        properties: Object.keys(t.inputSchema?.properties ?? {}).sort(),
        required: [...(t.inputSchema?.required ?? [])].sort(),
        readOnly: t.annotations?.readOnlyHint === true,
      },
    ]);
  const note =
    `Tool names, argument names, required arguments and read-only labels ` +
    `(annotations.readOnlyHint) of ${NAME}'s MCP server (${UPSTREAM.replace(/^https?:\/\//, '')}), ` +
    `from its tools/list on ${new Date().toISOString().slice(0, 10)}. ` +
    `Names only: no descriptions, no account data.`;
  // Formatted with the repo's own settings, so the file passes `pnpm check`
  // and a refresh shows only what the provider changed.
  const json = JSON.stringify({ _note: note, tools: Object.fromEntries(entries) }, null, 2);
  const options = (await prettier.resolveConfig(FIXTURE)) ?? {};
  writeFileSync(FIXTURE, await prettier.format(json, { ...options, filepath: FIXTURE }));
  console.log(`Fixture written: ${FIXTURE} (${entries.length} tools)`);
}

console.log(`--- ${tools.length} TOOLS ---\n`);
for (const t of tools) {
  const a = t.annotations ?? {};
  const flags = [
    a.readOnlyHint === true ? 'read-only' : null,
    a.destructiveHint === true ? 'DESTRUCTIVE' : null,
  ]
    .filter(Boolean)
    .join(', ');
  console.log(`  ${t.name}${flags ? `   [${flags}]` : ''}`);
  const desc = String(t.description ?? '').split('\n')[0];
  if (desc) console.log(`      ${desc.slice(0, 100)}`);
  const props = Object.keys(t.inputSchema?.properties ?? {});
  if (props.length) {
    const required = new Set(t.inputSchema?.required ?? []);
    console.log(
      `      args: ${props.map((p) => (required.has(p) ? `${p}*` : p)).join(', ')}   (* required)`,
    );
  }
}

if (EXPECT.length) {
  const present = new Set(tools.map((t) => t.name));
  const missing = EXPECT.filter((n) => !present.has(n));
  console.log(`\n--- EXPECTED NAMES ---`);
  if (missing.length === 0) {
    console.log(`  OK — all ${EXPECT.length} present.`);
  } else {
    console.log(`  MISSING: ${missing.join(', ')}`);
    console.log('  A connector declaring these would fail at call time, not at build time.');
    process.exitCode = 1;
  }
}

// A starting point, not an answer. Roster exposes a CURATED subset — the whole
// surface is what the escape hatch is for — and `mutates` still has to be
// decided per tool, because a wrong `false` there silently bypasses the write
// gate. It is required: the draft says false only where the provider labels
// the tool read-only, and true everywhere else.
console.log(`\n--- DRAFT connector tools (curate before use) ---\n`);
for (const t of tools) {
  const a = t.annotations ?? {};
  const rosterName = PREFIX && t.name.startsWith(PREFIX) ? t.name.slice(PREFIX.length) : t.name;
  const mutates = `\n    mutates: ${a.readOnlyHint === true ? 'false' : 'true'},`;
  console.log(`  {
    name: ${JSON.stringify(rosterName)},
    upstreamName: ${JSON.stringify(t.name)},
    description: ${JSON.stringify(
      String(t.description ?? '')
        .split('\n')[0]
        .slice(0, 90),
    )},${mutates}
    inputSchema: ${JSON.stringify(t.inputSchema ?? { type: 'object' })},
  },`);
}
console.log();

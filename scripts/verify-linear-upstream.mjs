#!/usr/bin/env node
/**
 * Verifies the assumption the whole proxy architecture rests on:
 * that Linear's remote MCP accepts a bearer token WE inject, and that the
 * upstream tool names our connector maps to actually exist.
 *
 * Everything built on the proxy pattern is wasted work if either is wrong, and
 * a provider can change both without notice. Run this before touching the
 * Linear connector's tool list, and whenever Linear tools start failing.
 *
 * Stores nothing. No DB, no vault, no wiring.
 *
 *   LINEAR_TOKEN=lin_api_xxx node scripts/verify-linear-upstream.mjs
 *
 * Token: Linear → Settings → API → Personal API keys (fastest), or an OAuth
 * access token. Which one works is itself a finding — report both if you have them.
 */

const TOKEN = process.env.LINEAR_TOKEN;
const UPSTREAM = 'https://mcp.linear.app/mcp';

// Must mirror `upstreamName` in packages/connectors/linear/src/index.ts.
const EXPECTED = [
  'list_issues',
  'get_issue',
  'list_teams',
  'list_projects',
  'list_issue_statuses',
  'list_documents',
  'get_document',
  'get_status_updates',
  'get_project',
  'list_milestones',
  'get_milestone',
  'list_cycles',
  'list_issue_labels',
  'list_users',
  'list_comments',
  'list_initiatives',
  'get_initiative',
  'list_project_labels',
  'list_templates',
  'get_template',
  'get_attachment',
  // Linear's writes are upserts. This script is what caught that `create_issue`
  // / `create_comment` do not exist upstream; the list has to be kept in step
  // with the connector or it reports PARTIAL against correct code.
  'save_issue',
  'save_comment',
  'delete_comment',
  'save_status_update',
  'delete_status_update',
  'save_document',
  'save_milestone',
  'save_project',
  'save_issue_label',
  'save_initiative',
  'delete_attachment',
];

if (!TOKEN) {
  console.error('Set LINEAR_TOKEN. Linear → Settings → API → Personal API keys.');
  process.exit(1);
}

/** Streamable HTTP replies with either JSON or an SSE frame; accept both. */
async function rpc(method, params, sessionId) {
  const res = await fetch(UPSTREAM, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
  });

  const text = await res.text();
  let json = null;
  if (text.trim().startsWith('{')) {
    json = JSON.parse(text);
  } else {
    // SSE: pull the last `data:` line.
    const line = text
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .pop();
    if (line) json = JSON.parse(line.slice(5).trim());
  }
  return { status: res.status, sessionId: res.headers.get('mcp-session-id'), json, raw: text };
}

console.log(`\nProbing ${UPSTREAM} with an injected bearer token...\n`);

const init = await rpc('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'roster-upstream-spike', version: '0.0.0' },
});

if (init.status === 401 || init.status === 403) {
  console.log(`[FAIL] ${init.status} — Linear rejected the injected token.`);
  console.log(init.raw.slice(0, 400));
  console.log('\n--- VERDICT ---');
  console.log('Bearer injection does NOT work with this token type.');
  console.log('If this was a personal API key, retry with an OAuth access token before');
  console.log('concluding. If OAuth also fails, the connector cannot be a pure HTTP');
  console.log('proxy — it needs Linear GraphQL directly, and the "proxy upstream MCPs"');
  console.log('strategy needs rethinking for the whole long tail.');
  process.exit(1);
}

if (init.status >= 400 || init.json?.error) {
  console.log(
    `[FAIL] initialize → ${init.status}`,
    JSON.stringify(init.json?.error ?? init.raw.slice(0, 300)),
  );
  process.exit(1);
}

console.log(
  `[OK] initialize → ${init.status}  server: ${init.json?.result?.serverInfo?.name ?? '?'}`,
);

const list = await rpc('tools/list', {}, init.sessionId);
const tools = list.json?.result?.tools;

if (!Array.isArray(tools)) {
  console.log(`[FAIL] tools/list → ${list.status}`, list.raw.slice(0, 300));
  process.exit(1);
}

const names = tools.map((t) => t.name);
console.log(`[OK] tools/list → ${names.length} tools upstream\n`);

const missing = EXPECTED.filter((n) => !names.includes(n));
for (const n of EXPECTED) console.log(`  ${names.includes(n) ? 'OK     ' : 'MISSING'} ${n}`);

console.log('\n--- VERDICT ---');
if (!missing.length) {
  console.log('PASS — bearer injection works AND all 6 upstreamName mappings are correct.');
  console.log('The proxy architecture holds. Safe to build the Step 3 wiring.');
} else {
  console.log(
    `PARTIAL — injection works, but ${missing.length} mapping(s) are wrong: ${missing.join(', ')}`,
  );
  console.log('Fix upstreamName in packages/connectors/linear/src/index.ts before wiring;');
  console.log('every one of those tools would fail at runtime today.');
  console.log('\nUpstream tool names actually available:');
  console.log('  ' + names.join(', '));
}

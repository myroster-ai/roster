/**
 * Live check of the write gate against a RUNNING gateway, over real HTTP.
 *
 * Companion to test/http-session.test.ts, which covers the same ground against
 * fakes. This one exists because the fakes agreed with the implementation every
 * single time it was wrong: the gate shipped green and still refused every
 * write, and only a real client talking to a real server showed it.
 *
 * It answers the elicitation the way a person would, so it covers the one path
 * headless Claude Code cannot reach — approval. (Headless has no human, so it
 * cancels, which exercises refusal but never success.)
 *
 * WARNING: the approve case performs a REAL write: it creates one Linear issue
 * in the team you name. There is no default account or team, so that it cannot
 * be pointed at a workspace by accident. Use a throwaway team.
 *
 *   cd apps/gateway-server              # pnpm does not hoist the SDK
 *   ROSTER_TOKEN=rst_... ROSTER_ACCOUNT=work ROSTER_TEAM='Sandbox' \
 *     node scripts/verify-write-gate.mjs
 *
 * Env:
 *   ROSTER_ACCOUNT  alias of a connected Linear account (required)
 *   ROSTER_TEAM     Linear team the test issue is created in (required)
 *   ROSTER_TOKEN    your Roster API token
 *   ROSTER_OWNER    instead of a token, against a gateway in dev mode: the
 *                   owner id to send
 *   ROSTER_URL      default http://127.0.0.1:8080/mcp
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const ENDPOINT = process.env.ROSTER_URL ?? 'http://127.0.0.1:8080/mcp';
const ACCOUNT = process.env.ROSTER_ACCOUNT;
const TEAM = process.env.ROSTER_TEAM;
const TOKEN = process.env.ROSTER_TOKEN;
const OWNER = process.env.ROSTER_OWNER;

if (!ACCOUNT || !TEAM) {
  console.error(
    'Set ROSTER_ACCOUNT (a connected Linear alias) and ROSTER_TEAM (a throwaway team).',
  );
  process.exit(1);
}

const headers = TOKEN
  ? { Authorization: `Bearer ${TOKEN}` }
  : OWNER
    ? { 'x-roster-owner': OWNER }
    : undefined;

let failures = 0;

/** `detail` is printed only on failure, so a passing line can never read like a problem. */
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) {
    failures++;
    if (detail) console.log(`      ${String(detail).replace(/\n/g, '\n      ')}`);
  }
}

async function withClient(answer, fn) {
  const prompts = [];
  const client = new Client(
    { name: 'write-gate-verifier', version: '0.0.1' },
    { capabilities: { elicitation: {} } },
  );
  client.setRequestHandler(ElicitRequestSchema, async (req) => {
    prompts.push(req.params.message);
    return answer;
  });
  const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
    requestInit: headers ? { headers } : undefined,
  });
  await client.connect(transport);
  try {
    return { result: await fn(client), prompts };
  } finally {
    await client.close();
  }
}

// The gate asks for no fields: pressing Accept IS the approval, and anything
// else is a refusal.
const APPROVE = { action: 'accept', content: {} };
const DECLINE = { action: 'decline' };
const CANCEL = { action: 'cancel' };

const text = (r) => (r?.content ?? []).map((c) => c.text ?? '').join('\n');
const issue = (account, title) => ({
  name: 'linear_create_issue',
  arguments: { account, team: TEAM, title },
});

console.log(`Verifying ${ENDPOINT} — account "${ACCOUNT}", team "${TEAM}"\n`);

// A read must never interrupt the user.
{
  const { result, prompts } = await withClient(APPROVE, (c) =>
    c.callTool({ name: 'linear_list_teams', arguments: { account: ACCOUNT } }),
  );
  check('read does not prompt', prompts.length === 0, `prompts=${prompts.length}`);
  check('read succeeds', result.isError === false, text(result).slice(0, 200));
}

// Declining must stop the write, and the prompt must identify the account.
{
  const { result, prompts } = await withClient(DECLINE, (c) =>
    c.callTool(issue(ACCOUNT, 'GATE DECLINE — must not exist')),
  );
  check('decline prompts exactly once', prompts.length === 1, `prompts=${prompts.length}`);
  if (prompts[0]) console.log(`\n--- prompt as the user sees it ---\n${prompts[0]}\n---\n`);
  check('prompt names the account', (prompts[0] ?? '').includes(ACCOUNT), prompts[0]);
  check('prompt shows the arguments', (prompts[0] ?? '').includes('GATE DECLINE'), prompts[0]);
  check('decline refuses', result.isError === true, text(result));
}

// Dismissing the prompt is not an approval.
{
  const { result } = await withClient(CANCEL, (c) =>
    c.callTool(issue(ACCOUNT, 'GATE CANCEL — must not exist')),
  );
  check('cancel refuses', result.isError === true, text(result));
}

// roster_call forwards anything, so it is gated regardless of the tool name.
{
  const { result, prompts } = await withClient(DECLINE, (c) =>
    c.callTool({
      name: 'roster_call',
      arguments: { provider: 'linear', account: ACCOUNT, tool: 'list_teams', args: {} },
    }),
  );
  check('roster_call prompts for a read-shaped tool', prompts.length === 1);
  check('roster_call decline refuses', result.isError === true, text(result));
}

// Approval must actually let the write through — the path headless cannot test.
{
  const title = `Roster write-gate verification ${new Date().toISOString()}`;
  const { result, prompts } = await withClient(APPROVE, (c) => c.callTool(issue(ACCOUNT, title)));
  check('approve prompts exactly once', prompts.length === 1);
  check('approve performs the write', result.isError === false, text(result).slice(0, 300));
  // The upstream payload arrives JSON-encoded inside a JSON text block, so the
  // quotes around "url" may themselves be escaped.
  const url = /\\?"url\\?":\\?"([^"\\]+)/.exec(text(result))?.[1];
  if (url) console.log(`\n      created: ${url}   (delete it when done)\n`);
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);

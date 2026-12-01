/**
 * `roster stdio`: MCP over stdin and stdout, so a directory can read the tool list.
 *
 * Glama (and anything like it) builds the repository and speaks to the process
 * on standard streams. It cannot be pointed at a remote server, and the HTTP
 * gateway will not start without Postgres and a vault key. This command starts
 * with neither, and with no network: the tools are the real definitions, and a
 * call is answered with a refusal. Nothing in this file opens a database, reads
 * a secret, or forwards a call.
 *
 * Standard output is the protocol only. The one log line goes to standard error,
 * which is where a proxy that wraps this process looks for logs.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { ConnectorRegistry } from '@roster/connector-sdk';
import { brandIdentity } from './brand.js';
import { BUNDLED_CONNECTORS } from './bundled-connectors.js';
import { connectorToolDescriptors } from './connector-router.js';
import { managementToolDescriptors } from './server.js';
import { VERSION } from './version.js';

/**
 * Shown for every tool call. Static on purpose: the arguments are never copied
 * into it, so a probe that sends a token does not get that token back.
 */
export const STDIO_INTROSPECTION_ONLY =
  "Roster's stdio mode is for introspection only. It lists tools and does not " +
  'use any account, so this call was not performed. Roster is meant to be ' +
  'self-hosted: run it with Docker or on Railway, then connect your assistant ' +
  'over HTTP. https://github.com/myroster-ai/roster/blob/main/docs/deployment.md';

/** The tools a fully configured gateway exposes, including connectors that need setup. */
export function introspectionTools() {
  const registry = new ConnectorRegistry();
  for (const def of BUNDLED_CONNECTORS) registry.register(def);
  return [...managementToolDescriptors(), ...connectorToolDescriptors(registry)];
}

/**
 * An MCP server whose only job is to describe Roster.
 *
 * The call handler does not look the tool up. A branch that recognised a name
 * and then ran the real handler would be able to reach an account, which is
 * the outcome this process exists to make impossible.
 */
export function createIntrospectionServer(): Server {
  // No public URL is passed in, so no icon is advertised. Icons would have to
  // be absolute and on this process's own origin, and this process has none.
  const { identity } = brandIdentity({});
  const server = new Server(
    { name: 'roster', version: VERSION, ...identity },
    {
      capabilities: { tools: {}, resources: {}, prompts: {} },
      instructions: STDIO_INTROSPECTION_ONLY,
    },
  );
  const tools = introspectionTools();

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async (): Promise<CallToolResult> => {
    return {
      content: [{ type: 'text', text: STDIO_INTROSPECTION_ONLY }],
      isError: true,
    };
  });
  // Empty, not "method not found": a directory probes these, and Roster has
  // neither resources nor prompts to offer.
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: [],
  }));
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [] }));

  return server;
}

/**
 * Serve until the client closes stdin.
 *
 * Resolves only if connecting fails. A running server stays up, the same way
 * `roster serve` does, so the process exit code is decided by the caller.
 */
export async function startStdio(): Promise<void> {
  // stderr, never stdout. A proxy parses stdout as JSON-RPC and treats any
  // other byte as a broken server.
  console.error('Roster stdio: introspection only. No database, no secrets, and no tool will run.');
  const server = createIntrospectionServer();
  await server.connect(new StdioServerTransport());
  // The transport keeps stdin open after the client has gone, which would leave
  // a directory's probe process sitting there. Once the pipe closes there is
  // nothing left to answer.
  process.stdin.on('end', () => {
    process.exit(0);
  });
}

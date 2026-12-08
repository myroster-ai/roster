/**
 * `roster stdio`, the mode a directory uses to read the tool list.
 *
 * Two layers. In memory, the list has to be the list a fully configured gateway
 * would serve, including Gmail, which the HTTP gateway hides until its OAuth
 * client is set. Over a real stdin/stdout process, the same list has to come
 * back with nothing but protocol on stdout, and a tool call has to be the
 * introspection refusal — including `roster_list_accounts`, whose real handler
 * would otherwise answer `[]` and look like an empty account list.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { AccountService } from '@roster/accounts';
import { ConnectorRegistry, type UpstreamCaller } from '@roster/connector-sdk';
import { describe, expect, it } from 'vitest';
import { BUNDLED_CONNECTORS } from '../src/bundled-connectors';
import { ConnectorRouter } from '../src/connector-router';
import { WORKSPACE_ROOT } from '../src/paths';
import { createRosterServer } from '../src/server';
import { STDIO_INTROSPECTION_ONLY, createIntrospectionServer } from '../src/stdio';

/**
 * 6 management + Linear 40 + Cloudflare 4 + Craft 2 + Notion 56 + ClickUp 66 +
 * Stacklist 57 + Gmail 9 + roster_call.
 */
const FULL_CATALOG_SIZE = 241;

async function listedBy(server: Server) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'catalog-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return (await client.listTools()).tools;
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

/** A gateway with every bundled connector switched on, the way stdio must look. */
function fullyEnabledServer(): Server {
  const registry = new ConnectorRegistry();
  for (const def of BUNDLED_CONNECTORS) registry.register(def);
  // The list is built from the registry alone. These two are never called, and
  // a throw from either would mean the catalog path had started doing real work.
  const router = new ConnectorRouter(
    registry,
    new Proxy({} as AccountService, {
      get: () => {
        throw new Error('stdio catalog touched the account service');
      },
    }),
    new Proxy({} as UpstreamCaller, {
      get: () => {
        throw new Error('stdio catalog touched the upstream');
      },
    }),
  );
  return createRosterServer({ ownerId: 'user_test' }, { router });
}

describe('the introspection catalog', () => {
  it('matches a gateway that has every connector, including Gmail', async () => {
    const introspection = await listedBy(createIntrospectionServer());
    const enabled = await listedBy(fullyEnabledServer());
    expect(introspection).toEqual(enabled);
    expect(introspection).toHaveLength(FULL_CATALOG_SIZE);
    expect(introspection.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        'roster_list_accounts',
        'roster_disconnect_account',
        'linear_list_issues',
        'gmail_search_threads',
        'gmail_create_draft',
        'roster_call',
      ]),
    );
    const gmail = introspection.find((tool) => tool.name === 'gmail_search_threads');
    const required = (gmail?.inputSchema as { required?: string[] } | undefined)?.required;
    expect(required).toContain('account');
  });
});

interface Rpc {
  jsonrpc?: string;
  id?: number;
  result?: {
    protocolVersion?: string;
    serverInfo?: { name?: string };
    capabilities?: { tools?: unknown; resources?: unknown; prompts?: unknown };
    instructions?: string;
    tools?: Array<{ name: string; description?: string; inputSchema?: unknown }>;
    resources?: unknown[];
    prompts?: unknown[];
    resourceTemplates?: unknown[];
    content?: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  error?: { message?: string };
}

const POISON_PASSWORD = 's3cr3t-Pa55word';
const PROBE_TOKEN = 'rst_super-secret-probe-token';

function startChild(): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, ['--import', 'tsx', 'apps/gateway-server/src/main.ts', 'stdio'], {
    cwd: WORKSPACE_ROOT,
    env: {
      ...process.env,
      // Production, and a database that is not there. The HTTP gateway refuses
      // this. stdio must still answer, and must not dial the address.
      NODE_ENV: 'production',
      DATABASE_URL: `postgres://roster:${POISON_PASSWORD}@127.0.0.1:1/roster`,
      ROSTER_MASTER_KEY: 'not-a-real-master-key',
      ROSTER_TOKENS: 'alice:sha256:deadbeef',
      ROSTER_TOKEN: PROBE_TOKEN,
      ROSTER_OAUTH_GMAIL_CLIENT_ID: '',
      ROSTER_OAUTH_GMAIL_CLIENT_SECRET: '',
      ROSTER_ALLOW_DEV_OWNER: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function session(child: ChildProcessWithoutNullStreams) {
  const stdout: string[] = [];
  let stderr = '';
  const pending: string[] = [];
  const waiters: Array<(line: string) => void> = [];

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });

  let buffer = '';
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      stdout.push(line);
      const waiter = waiters.shift();
      if (waiter) waiter(line);
      else pending.push(line);
      newline = buffer.indexOf('\n');
    }
  });

  function nextLine(): Promise<string> {
    const queued = pending.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`no protocol message. stderr:\n${stderr}\nstdout:\n${stdout.join('\n')}`));
      }, 15_000);
      waiters.push((line) => {
        clearTimeout(timer);
        resolve(line);
      });
    });
  }

  function request(id: number, method: string, params: Record<string, unknown> = {}): Promise<Rpc> {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return nextLine().then((line) => JSON.parse(line) as Rpc);
  }

  function notify(method: string): void {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  }

  return { request, notify, stdout, stderrText: () => stderr };
}

describe('roster stdio over stdin/stdout', () => {
  it('answers initialize, tools/list and a refused tool call, with protocol only on stdout', async () => {
    const child = startChild();
    const spoke = session(child);
    try {
      const init = await spoke.request(1, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'directory-probe', version: '0.0.0' },
      });
      expect(init.error).toBeUndefined();
      expect(init.result?.protocolVersion).toBe('2025-06-18');
      expect(init.result?.serverInfo?.name).toBe('roster');
      expect(init.result?.capabilities?.tools).toBeDefined();
      expect(init.result?.capabilities?.resources).toBeDefined();
      expect(init.result?.capabilities?.prompts).toBeDefined();
      expect(init.result?.instructions).toContain('introspection only');

      spoke.notify('notifications/initialized');

      const listed = await spoke.request(2, 'tools/list');
      const tools = listed.result?.tools ?? [];
      expect(tools).toHaveLength(FULL_CATALOG_SIZE);
      const introspection = await listedBy(createIntrospectionServer());
      expect(tools.map((tool) => tool.name)).toEqual(introspection.map((tool) => tool.name));
      expect(tools.map((tool) => tool.description)).toEqual(
        introspection.map((tool) => tool.description),
      );

      // The real handler returns [] when nothing is stored. That would read
      // as a working server with no accounts, which this mode is not.
      const accounts = await spoke.request(3, 'tools/call', {
        name: 'roster_list_accounts',
        arguments: {},
      });
      expect(accounts.result?.isError).toBe(true);
      expect(accounts.result?.content?.[0]?.text).toBe(STDIO_INTROSPECTION_ONLY);

      const draft = await spoke.request(4, 'tools/call', {
        name: 'gmail_create_draft',
        arguments: { account: 'personal', to: 'a@example.com', subject: PROBE_TOKEN },
      });
      expect(draft.result?.isError).toBe(true);
      expect(draft.result?.content?.[0]?.text).toBe(STDIO_INTROSPECTION_ONLY);
      expect(draft.result?.content?.[0]?.text).not.toContain(PROBE_TOKEN);

      const disconnect = await spoke.request(5, 'tools/call', {
        name: 'roster_disconnect_account',
        arguments: { provider: 'gmail', account: 'personal' },
      });
      expect(disconnect.result?.isError).toBe(true);
      expect(disconnect.result?.content?.[0]?.text).toContain(
        'https://github.com/myroster-ai/roster/blob/main/docs/deployment.md',
      );
      expect(disconnect.result?.content?.[0]?.text).toMatch(/Docker/);
      expect(disconnect.result?.content?.[0]?.text).toMatch(/Railway/);
      expect(disconnect.result?.content?.[0]?.text).toMatch(/self-hosted/);

      const resources = await spoke.request(6, 'resources/list');
      expect(resources.result?.resources).toEqual([]);
      const templates = await spoke.request(7, 'resources/templates/list');
      expect(templates.result?.resourceTemplates).toEqual([]);
      const prompts = await spoke.request(8, 'prompts/list');
      expect(prompts.result?.prompts).toEqual([]);

      for (const line of spoke.stdout) {
        expect(line.length).toBeGreaterThan(0);
        const message = JSON.parse(line) as Rpc;
        expect(message.jsonrpc).toBe('2.0');
      }
      const stderr = spoke.stderrText();
      expect(stderr).toMatch(/introspection only/);
      expect(stderr).not.toContain(POISON_PASSWORD);
      expect(stderr).not.toContain(PROBE_TOKEN);
      expect(spoke.stdout.join('\n')).not.toContain(POISON_PASSWORD);
      expect(spoke.stdout.join('\n')).not.toContain('Roster stdio:');
    } finally {
      child.stdin.end();
      const code = await new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve(null);
        }, 5_000);
        child.on('exit', (exitCode) => {
          clearTimeout(timer);
          resolve(exitCode);
        });
      });
      expect(code).toBe(0);
    }
  }, 20_000);
});

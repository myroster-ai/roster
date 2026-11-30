/**
 * Brand assets: reachable without credentials, and actually advertised on the
 * MCP handshake.
 *
 * The handshake assertion is the one that matters. `icons` is easy to set on the
 * `Implementation` object and never verify, and the failure is invisible from the
 * server side — so this drives a real client over a real socket and reads back
 * what it was told, rather than inspecting the object we passed in.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server as HttpServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/http';
import { DevOwnerResolver } from '../src/auth';
import { brandIdentity, publicBaseUrl } from '../src/brand';

const OWNER = '00000000-0000-4000-8000-0000000000aa';
const PUBLIC_URL = 'https://mcp.example.test';

describe('publicBaseUrl', () => {
  it('is undefined when unset or blank', () => {
    expect(publicBaseUrl({})).toBeUndefined();
    expect(publicBaseUrl({ ROSTER_PUBLIC_URL: '   ' })).toBeUndefined();
  });

  it('keeps the origin and strips trailing slashes', () => {
    expect(publicBaseUrl({ ROSTER_PUBLIC_URL: 'https://roster.example.com/' })).toBe(
      'https://roster.example.com',
    );
    expect(publicBaseUrl({ ROSTER_PUBLIC_URL: 'https://example.test/base//' })).toBe(
      'https://example.test/base',
    );
  });

  it('refuses anything that is not http(s), rather than emitting a bad icon URL', () => {
    expect(publicBaseUrl({ ROSTER_PUBLIC_URL: 'file:///etc/passwd' })).toBeUndefined();
    expect(publicBaseUrl({ ROSTER_PUBLIC_URL: 'javascript:alert(1)' })).toBeUndefined();
    expect(publicBaseUrl({ ROSTER_PUBLIC_URL: 'not a url' })).toBeUndefined();
  });
});

describe('brandIdentity', () => {
  it('carries title and website even with no public URL configured', () => {
    const { identity } = brandIdentity({});
    expect(identity.title).toBe('Roster');
    expect(identity.websiteUrl).toBe('https://myroster.ai');
  });

  it('advertises no icons without a public URL, and says so', () => {
    const { identity, note } = brandIdentity({});
    expect(identity.icons).toBeUndefined();
    expect(note).toMatch(/ROSTER_PUBLIC_URL/);
  });

  it('builds absolute icon URLs on the configured origin', () => {
    const { identity } = brandIdentity({ ROSTER_PUBLIC_URL: `${PUBLIC_URL}/` });
    expect(identity.icons).toEqual([
      { src: `${PUBLIC_URL}/icon.svg`, mimeType: 'image/svg+xml', sizes: ['any'], theme: 'dark' },
      {
        src: `${PUBLIC_URL}/icon-512.png`,
        mimeType: 'image/png',
        sizes: ['512x512'],
        theme: 'dark',
      },
      {
        src: `${PUBLIC_URL}/icon-light-512.png`,
        mimeType: 'image/png',
        sizes: ['512x512'],
        theme: 'light',
      },
    ]);
  });

  it('offers a light-background variant so a client can match its own theme', () => {
    const { identity } = brandIdentity({ ROSTER_PUBLIC_URL: PUBLIC_URL });
    const themes = identity.icons?.map((i) => i.theme);
    expect(themes).toContain('light');
    expect(themes).toContain('dark');
  });
});

describe('over HTTP', () => {
  let http: HttpServer;
  let origin: string;

  beforeAll(async () => {
    const { identity } = brandIdentity({ ROSTER_PUBLIC_URL: PUBLIC_URL });
    const { app } = createApp({
      resolver: new DevOwnerResolver({ allowDevOwner: true }),
      deps: {},
      identity,
    });
    await new Promise<void>((done) => {
      http = app.listen(0, '127.0.0.1', done);
    });
    const { port } = http.address() as AddressInfo;
    origin = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((done) => http.close(() => done()));
  });

  it('serves favicon.ico with no credentials at all', async () => {
    const res = await fetch(`${origin}/favicon.ico`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('image/x-icon');
    // ICO magic: reserved=0, type=1 (icon).
    const head = Buffer.from(await res.arrayBuffer()).subarray(0, 4);
    expect([...head]).toEqual([0, 0, 1, 0]);
  });

  it('serves icon.svg as SVG', async () => {
    const res = await fetch(`${origin}/icon.svg`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('image/svg+xml');
    expect(await res.text()).toContain('<svg');
  });

  it('serves the PNG icons the MCP metadata points at', async () => {
    for (const name of ['icon-512.png', 'icon-192.png', 'icon-light-512.png']) {
      const res = await fetch(`${origin}/${name}`);
      expect(res.status, name).toBe(200);
      expect(res.headers.get('content-type'), name).toContain('image/png');
    }
  });

  it('does not serve anything outside the allowlist', async () => {
    const res = await fetch(`${origin}/og-image.png`);
    expect(res.status).toBe(404);
  });

  it('hands the icons to a real client during initialize', async () => {
    const client = new Client({ name: 'brand-test-client', version: '0.0.0' }, {});
    const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { 'x-roster-owner': OWNER } },
    });
    await client.connect(transport);

    const info = client.getServerVersion() as
      { name?: string; title?: string; websiteUrl?: string; icons?: { src: string }[] } | undefined;
    expect(info?.name).toBe('roster');
    expect(info?.title).toBe('Roster');
    expect(info?.websiteUrl).toBe('https://myroster.ai');
    expect(info?.icons?.map((i) => i.src)).toContain(`${PUBLIC_URL}/icon.svg`);

    await client.close();
  });
});

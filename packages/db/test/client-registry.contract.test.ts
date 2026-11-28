/**
 * OAuth client store, both implementations.
 *
 * The behaviour that matters is idempotence: registering is a side effect on the
 * PROVIDER, and a second registration leaves an orphan client nothing can clean
 * up. So "save twice, get the first one back" is the actual contract, not a
 * nicety — and it has to hold under a race, which is why Postgres upserts on the
 * natural key rather than checking-then-inserting.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import {
  createDb,
  InMemoryOAuthClientStore,
  PostgresOAuthClientStore,
  type DbHandle,
  type OAuthClientStore,
  type StoredOAuthClient,
} from '../src';

const PG_URL = process.env.ROSTER_TEST_DATABASE_URL;
const REDIRECT = 'http://127.0.0.1:8080/connect/linear/callback';

function client(over: Partial<StoredOAuthClient> = {}): StoredOAuthClient {
  return {
    provider: 'linear',
    issuer: 'https://mcp.linear.app',
    clientId: 'client-1',
    encClientSecret: null,
    kmsKeyVersion: null,
    redirectUri: REDIRECT,
    scopes: ['read', 'write'],
    ...over,
  };
}

interface Impl {
  name: string;
  setupAll?: () => Promise<void>;
  reset: () => Promise<OAuthClientStore>;
  teardownAll?: () => Promise<void>;
}

let handle: DbHandle | undefined;
let admin: Awaited<ReturnType<typeof openAdmin>> | undefined;
async function openAdmin() {
  const { default: postgres } = await import('postgres');
  return postgres(PG_URL as string, { max: 1, onnotice: () => {} });
}

const impls: Impl[] = [
  { name: 'InMemoryOAuthClientStore', reset: async () => new InMemoryOAuthClientStore() },
  ...(PG_URL
    ? [
        {
          name: 'PostgresOAuthClientStore',
          setupAll: async () => {
            admin = await openAdmin();
            handle = createDb(PG_URL as string, { max: 2 });
          },
          reset: async () => {
            await (admin as NonNullable<typeof admin>).unsafe(
              "DELETE FROM oauth_clients WHERE provider IN ('linear','notion')",
            );
            return new PostgresOAuthClientStore((handle as DbHandle).db);
          },
          teardownAll: async () => {
            await handle?.close();
            await admin?.end({ timeout: 5 });
            handle = undefined;
            admin = undefined;
          },
        } satisfies Impl,
      ]
    : []),
];

if (!PG_URL && process.env.CI) {
  throw new Error('ROSTER_TEST_DATABASE_URL is unset in CI — see .github/workflows/ci.yml');
}

for (const impl of impls) {
  describe(`OAuthClientStore contract — ${impl.name}`, () => {
    let store: OAuthClientStore;

    beforeAll(async () => {
      await impl.setupAll?.();
    }, 30_000);
    afterAll(async () => {
      await impl.teardownAll?.();
    });
    beforeEach(async () => {
      store = await impl.reset();
    });

    it('returns nothing before anything is registered', async () => {
      expect(await store.find('linear', REDIRECT)).toBeUndefined();
    });

    it('round-trips a saved client', async () => {
      await store.save(client());
      const found = await store.find('linear', REDIRECT);
      expect(found?.clientId).toBe('client-1');
      expect(found?.issuer).toBe('https://mcp.linear.app');
      expect(found?.scopes).toEqual(['read', 'write']);
      expect(found?.encClientSecret).toBeNull();
    });

    it('keeps the FIRST registration when saved twice', async () => {
      await store.save(client({ clientId: 'first' }));
      const second = await store.save(client({ clientId: 'second' }));
      // Whoever registered first is the client the provider knows about; the
      // loser's registration is orphaned and must not be adopted.
      expect(second.clientId).toBe('first');
      expect((await store.find('linear', REDIRECT))?.clientId).toBe('first');
    });

    it('treats a different redirect URI as a different client', async () => {
      await store.save(client({ clientId: 'local' }));
      await store.save(
        client({
          clientId: 'hosted',
          redirectUri: 'https://roster.example/connect/linear/callback',
        }),
      );
      expect((await store.find('linear', REDIRECT))?.clientId).toBe('local');
      expect(
        (await store.find('linear', 'https://roster.example/connect/linear/callback'))?.clientId,
      ).toBe('hosted');
    });

    it('keeps providers separate', async () => {
      await store.save(client({ provider: 'linear', clientId: 'lin' }));
      await store.save(client({ provider: 'notion', clientId: 'not' }));
      expect((await store.find('linear', REDIRECT))?.clientId).toBe('lin');
      expect((await store.find('notion', REDIRECT))?.clientId).toBe('not');
    });

    it('persists an encrypted secret when a provider issues a confidential client', async () => {
      await store.save(client({ encClientSecret: '{"ct":"secret"}', kmsKeyVersion: 'local:v1' }));
      const found = await store.find('linear', REDIRECT);
      expect(found?.encClientSecret).toBe('{"ct":"secret"}');
      expect(found?.kmsKeyVersion).toBe('local:v1');
    });
  });
}

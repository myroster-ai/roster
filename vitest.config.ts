import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

const pkg = (name: string) => resolve(import.meta.dirname, `packages/${name}/src/index.ts`);

export default defineConfig({
  resolve: {
    alias: {
      '@roster/core-domain': pkg('core-domain'),
      '@roster/vault': pkg('vault'),
      '@roster/redaction': pkg('redaction'),
      '@roster/db': pkg('db'),
      '@roster/connector-sdk': pkg('connector-sdk'),
      '@roster/refresher': pkg('refresher'),
      '@roster/testkit': pkg('testkit'),
      '@roster/accounts': pkg('accounts'),
      '@roster/connector-linear': resolve(
        import.meta.dirname,
        'packages/connectors/linear/src/index.ts',
      ),
      '@roster/connector-cloudflare': resolve(
        import.meta.dirname,
        'packages/connectors/cloudflare/src/index.ts',
      ),
      '@roster/connector-gmail': resolve(
        import.meta.dirname,
        'packages/connectors/gmail/src/index.ts',
      ),
      '@roster/connector-craft': resolve(
        import.meta.dirname,
        'packages/connectors/craft/src/index.ts',
      ),
      '@roster/connector-clickup': resolve(
        import.meta.dirname,
        'packages/connectors/clickup/src/index.ts',
      ),
      '@roster/connector-notion': resolve(
        import.meta.dirname,
        'packages/connectors/notion/src/index.ts',
      ),
      '@roster/connector-stacklist': resolve(
        import.meta.dirname,
        'packages/connectors/stacklist/src/index.ts',
      ),
    },
  },
  test: {
    include: ['packages/**/*.test.ts', 'apps/**/*.test.ts'],
    environment: 'node',
    // Migrations run ONCE here, before any test file opens a connection, rather
    // than in each suite's beforeAll. Parallel files applying DDL while other
    // files held row locks deadlocked roughly one run in four — see the file
    // for the lock-order inversion behind it. A no-op without
    // ROSTER_TEST_DATABASE_URL.
    globalSetup: ['./packages/db/test/global-setup.ts'],
  },
});

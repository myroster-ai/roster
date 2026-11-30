/**
 * The script built for Cloudflare's `execute` is RUN here, in a fresh V8
 * context with a fake `cloudflare.request`, rather than compared as text. What
 * matters is what the script does: that it makes exactly one request, with
 * exactly the values given, and nothing else, whatever those values contain.
 */

import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { CloudflareRequestError, buildChange, buildGet } from '../src/request';

const ACCOUNT = '0123456789abcdef0123456789abcdef';

/**
 * Run a built script and return every request it made, plus any global it
 * created. `account` stands for the `accountId` constant Cloudflare's `execute`
 * provides: a value, or an error it raises when read.
 */
async function run(code: string, account: string | { throws: string } = ACCOUNT) {
  const requests: unknown[] = [];
  const context = createContext({
    cloudflare: {
      request: (options: unknown) => {
        requests.push(JSON.parse(JSON.stringify(options)));
        return { success: true };
      },
    },
  });
  runInContext(
    typeof account === 'string'
      ? `globalThis.accountId = ${JSON.stringify(account)};`
      : `Object.defineProperty(globalThis, 'accountId', { get() { throw new Error(${JSON.stringify(account.throws)}); } });`,
    context,
  );
  const before = new Set(Object.keys(context));
  const fn = runInContext(`(${code})`, context) as () => Promise<unknown>;
  await fn();
  const touched = Object.keys(context).filter((k) => !before.has(k));
  return { requests, touched };
}

/** Strings that would break out of a hand-built script. */
const HOSTILE = [
  '"); globalThis.pwned = 1; ("',
  "'); globalThis.pwned = 1; ('",
  '`); globalThis.pwned = 1; (`',
  '${globalThis.pwned = 1}',
  '*/ globalThis.pwned = 1; /*',
  '\\"); globalThis.pwned = 1; //',
  ' globalThis.pwned = 1',
  '</script><script>globalThis.pwned = 1</script>',
];

describe('the harness', () => {
  it('notices a script that does more than one request', async () => {
    // Without this, a broken harness would pass every test below.
    const { requests, touched } = await run(
      'async () => { globalThis.pwned = 1; cloudflare.request({}); cloudflare.request({}); }',
    );
    expect(touched).toEqual(['pwned']);
    expect(requests).toHaveLength(2);
  });
});

describe('cloudflare_get', () => {
  it('makes one GET with the path, query and account given', async () => {
    const built = buildGet({
      path: '/zones',
      query: { per_page: 50, name: 'example.com', match: 'all', proxied: true },
      account_id: ACCOUNT,
    });
    expect(built.account_id).toBe(ACCOUNT);
    const { requests } = await run(built.code);
    expect(requests).toEqual([
      {
        method: 'GET',
        path: '/zones',
        query: { per_page: 50, name: 'example.com', match: 'all', proxied: true },
      },
    ]);
  });

  it('cannot be made to send anything but a GET', async () => {
    // The tool takes no method; one sent anyway is refused, not obeyed.
    expect(() => buildGet({ path: '/zones', method: 'DELETE' })).toThrow(CloudflareRequestError);
    expect(() => buildGet({ path: '/zones', body: { a: 1 } })).toThrow(CloudflareRequestError);
    const { requests } = await run(buildGet({ path: '/zones' }).code);
    expect(requests).toEqual([{ method: 'GET', path: '/zones' }]);
  });

  it('puts the account acted on where the path says {account_id}', async () => {
    const built = buildGet({ path: '/accounts/{account_id}/workers/scripts' });
    expect(built.account_id).toBeUndefined();
    const { requests } = await run(built.code);
    expect(requests).toEqual([{ method: 'GET', path: `/accounts/${ACCOUNT}/workers/scripts` }]);
  });

  it('leaves the choice of account to Cloudflare when it is ambiguous', async () => {
    // Cloudflare's `accountId` throws when the login reaches several accounts
    // and none was named. The script must surface that, not guess.
    const code = buildGet({ path: '/accounts/{account_id}/workers/scripts' }).code;
    await expect(run(code, { throws: 'pass account_id' })).rejects.toThrow('pass account_id');
  });

  it('does not read the account when the path does not need it', async () => {
    const code = buildGet({ path: '/accounts' }).code;
    await expect(run(code, { throws: 'should not be read' })).resolves.toBeDefined();
  });
});

describe('cloudflare_change', () => {
  it('makes one request with the method, path, query and body given', async () => {
    const body = { type: 'A', name: 'www', content: '192.0.2.1', ttl: 1, proxied: false };
    const built = buildChange({
      method: 'POST',
      path: '/zones/abc/dns_records',
      query: { dry_run: false },
      body,
    });
    const { requests } = await run(built.code);
    expect(requests).toEqual([
      { method: 'POST', path: '/zones/abc/dns_records', query: { dry_run: false }, body },
    ]);
  });

  it('takes only the methods that change something', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(() => buildChange({ method, path: '/zones/abc' })).not.toThrow();
    }
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'delete', 'TRACE', '', 1, undefined]) {
      expect(() => buildChange({ method, path: '/zones/abc' }), String(method)).toThrow(
        CloudflareRequestError,
      );
    }
  });

  it('sends a body that is a string, an array or a number as that value', async () => {
    for (const body of ['SELECT 1', [1, 2], 3, null, false]) {
      const { requests } = await run(buildChange({ method: 'PUT', path: '/x', body }).code);
      expect(requests).toEqual([{ method: 'PUT', path: '/x', body }]);
    }
  });

  it('sends a "__proto__" key the person approved, rather than dropping it', async () => {
    // In an object literal `"__proto__": …` sets the prototype, so a script
    // written as one would send a body without the field the prompt showed.
    const body = JSON.parse('{"__proto__":{"proxied":false},"name":"www"}') as unknown;
    const query = JSON.parse('{"__proto__":"1","page":2}') as Record<string, unknown>;
    const { requests } = await run(buildChange({ method: 'PUT', path: '/x', query, body }).code);
    expect(JSON.stringify(requests)).toBe(
      '[{"method":"PUT","path":"/x","query":{"__proto__":"1","page":2},' +
        '"body":{"__proto__":{"proxied":false},"name":"www"}}]',
    );
  });

  it('refuses a body JSON cannot carry, or one too large to approve', () => {
    expect(() => buildChange({ method: 'PUT', path: '/x', body: () => 1 })).toThrow(
      CloudflareRequestError,
    );
    expect(() =>
      buildChange({ method: 'PUT', path: '/x', body: { blob: 'a'.repeat(100_001) } }),
    ).toThrow(CloudflareRequestError);
  });
});

describe('nothing a model sends becomes code', () => {
  for (const hostile of HOSTILE) {
    it(`keeps ${JSON.stringify(hostile)} a value`, async () => {
      // In the body and the query value, where any character is allowed, the
      // string must arrive unchanged and run nothing.
      const built = buildChange({
        method: 'PATCH',
        path: '/zones/abc/settings/x',
        query: { name: hostile },
        body: { value: hostile, [hostile]: hostile },
      });
      const { requests, touched } = await run(built.code);
      expect(requests).toEqual([
        {
          method: 'PATCH',
          path: '/zones/abc/settings/x',
          query: { name: hostile },
          body: { value: hostile, [hostile]: hostile },
        },
      ]);
      expect(touched).toEqual([]);
    });
  }

  it('refuses the same strings as a path, before anything is built', () => {
    for (const hostile of HOSTILE) {
      expect(() => buildGet({ path: `/zones/${hostile}` }), hostile).toThrow(
        CloudflareRequestError,
      );
    }
  });
});

describe('paths', () => {
  it('accepts the paths Cloudflare documents', () => {
    for (const path of [
      '/accounts',
      '/zones/023e105f4ecef8ad9ca31a8372d0c353/dns_records',
      '/accounts/{account_id}/r2/buckets/my-bucket',
      '/accounts/{account_id}/storage/kv/namespaces/abc/values/key%20with%20spaces',
      '/accounts/{account_id}/d1/database/db-id/query',
      // An encoded slash in a KV key is part of the key, not a segment break.
      '/accounts/{account_id}/storage/kv/namespaces/abc/values/a%2Fb',
      '/zones/abc/dns_records/x%2Ey',
      '/zones/abc/settings/min_tls_version',
    ]) {
      expect(() => buildGet({ path }), path).not.toThrow();
    }
  });

  it('refuses a path that could leave the API or climb out of it', () => {
    for (const path of [
      '',
      'zones',
      'https://evil.example/zones',
      '//evil.example/zones',
      '/zones/../user/tokens',
      '/zones/./abc',
      '/..',
      // Percent-encoded dots: a URL parser reads these as `..` and climbs out.
      '/zones/abc/dns_records/%2e%2e/%2E%2e/accounts/x/workers/scripts/prod',
      '/zones/%2e',
      '/zones/.%2E/x',
      '/zones?per_page=50',
      '/zones#x',
      '/zones/a b',
      '/zones\\abc',
      '/accounts/{other}/x',
      '/accounts/{account_id/x',
      `/${'a'.repeat(2048)}`,
    ]) {
      expect(() => buildGet({ path }), path).toThrow(CloudflareRequestError);
    }
    expect(() => buildGet({})).toThrow(CloudflareRequestError);
    expect(() => buildGet({ path: 42 })).toThrow(CloudflareRequestError);
  });
});

describe('query and account', () => {
  it('refuses a query that is not a flat object of simple values', () => {
    for (const query of [[], 'per_page=50', null, { a: { b: 1 } }, { a: [1] }, { a: NaN }]) {
      expect(() => buildGet({ path: '/zones', query }), JSON.stringify(query)).toThrow(
        CloudflareRequestError,
      );
    }
    expect(() => buildGet({ path: '/zones', query: { 'bad name': 1 } })).toThrow(
      CloudflareRequestError,
    );
    const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`p${i}`, i]));
    expect(() => buildGet({ path: '/zones', query: many })).toThrow(CloudflareRequestError);
  });

  it('leaves an empty query out', async () => {
    const { requests } = await run(buildGet({ path: '/zones', query: {} }).code);
    expect(requests).toEqual([{ method: 'GET', path: '/zones' }]);
  });

  it('accepts only a real account id', () => {
    for (const account_id of ['ABC', ACCOUNT.toUpperCase(), `${ACCOUNT}0`, '', 7]) {
      expect(() => buildGet({ path: '/zones', account_id }), String(account_id)).toThrow(
        CloudflareRequestError,
      );
    }
  });

  it('names the arguments it does not know', () => {
    expect(() => buildGet({ path: '/zones', truncate: false })).toThrow(
      /Unknown argument: truncate/,
    );
  });
});

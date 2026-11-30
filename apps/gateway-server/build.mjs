/**
 * Build the release bundle: dist/roster.mjs.
 *
 * Roster runs from TypeScript source in development (tsx). A release should not
 * carry a compiler, so this turns the gateway and every workspace package it
 * uses into one JavaScript file that plain `node` runs.
 *
 * Third-party packages are NOT bundled. They stay as ordinary imports and are
 * installed next to the bundle from the lockfile, for two reasons: the exact
 * versions in an image can then be read off its node_modules (and its SBOM),
 * and some of them (the Cloud KMS client's gRPC stack) load files at runtime
 * in ways a bundler cannot follow.
 *
 * The version comes from ROSTER_VERSION, which the release workflow sets from
 * the git tag. Unset, the build says so rather than inventing a number.
 */

import { writeFileSync } from 'node:fs';
import { build } from 'esbuild';

const version = (process.env.ROSTER_VERSION ?? '').trim().replace(/^v/, '') || '0.0.0-dev';

/** Keep npm packages as imports; bundle relative files and @roster/* packages. */
const externalizeNpm = {
  name: 'externalize-npm',
  setup(b) {
    b.onResolve({ filter: /^[^./]/ }, (args) => {
      if (args.path.startsWith('@roster/')) return undefined;
      if (args.path.startsWith('node:')) return undefined;
      return { path: args.path, external: true };
    });
  },
};

const result = await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/roster.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  metafile: true,
  define: { __ROSTER_VERSION__: JSON.stringify(version) },
  plugins: [externalizeNpm],
  logLevel: 'warning',
});

// Every third-party package the bundle imports, by package name. The image
// build checks each one is installed exactly once (see Dockerfile), so a
// dependency that is declared in a workspace package but missing from the
// image fails the build instead of the first request that needs it.
const externals = new Set();
for (const output of Object.values(result.metafile.outputs)) {
  for (const imported of output.imports ?? []) {
    if (!imported.external || imported.path.startsWith('node:')) continue;
    const parts = imported.path.split('/');
    externals.add(imported.path.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]);
  }
}
const names = [...externals].sort();
writeFileSync('dist/externals.json', `${JSON.stringify(names, null, 2)}\n`);

const bytes = result.metafile.outputs['dist/roster.mjs'].bytes;
console.log(`roster ${version}: dist/roster.mjs (${Math.round(bytes / 1024)} kB)`);
console.log(`third-party imports: ${names.join(', ')}`);

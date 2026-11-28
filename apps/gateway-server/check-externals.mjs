/**
 * Prove the release bundle can find every third-party package it imports.
 *
 * Run during the image build, after production dependencies are installed
 * (see Dockerfile). The bundle is one file, so Node resolves ALL of its imports
 * from one place: this package's node_modules, then the repo root's. In the
 * source tree each workspace package resolves its own. Two things can therefore
 * be true in development and false in an image:
 *
 *  - A package is declared by a workspace package but was not installed where
 *    the bundle can reach it. Most would fail at startup, but the Cloud KMS
 *    client is imported only when KMS is configured, so it would fail for
 *    exactly the people who chose the stronger option, on their first start.
 *  - Two workspace packages want different versions of one dependency. The
 *    bundle can only get one of them, silently.
 *
 * Both fail the build here instead.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const externals = JSON.parse(readFileSync(join(here, 'dist', 'externals.json'), 'utf8'));

const versionAt = (dir) => {
  const manifest = join(dir, 'package.json');
  return existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')).version : undefined;
};

/** Every workspace package directory other than this one. */
const others = [];
for (const group of ['packages', 'packages/connectors', 'apps']) {
  const base = join(root, group);
  if (!existsSync(base)) continue;
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    const dir = join(base, entry.name);
    if (entry.isDirectory() && dir !== here) others.push(dir);
  }
}

const problems = [];
for (const name of externals) {
  // The two places Node will look, in order, starting from dist/roster.mjs.
  const resolved = [join(here, 'node_modules', name), join(root, 'node_modules', name)]
    .map((dir) => ({ dir, version: versionAt(dir) }))
    .find((candidate) => candidate.version !== undefined);

  if (!resolved) {
    problems.push(`${name}: not installed where the bundle can import it`);
    continue;
  }
  for (const dir of others) {
    const nested = versionAt(join(dir, 'node_modules', name));
    if (nested !== undefined && nested !== resolved.version) {
      problems.push(
        `${name}: the bundle gets ${resolved.version}, but ${dir.slice(root.length + 1)} ` +
          `was written against ${nested}`,
      );
    }
  }
  console.log(`  ${name}@${resolved.version}`);
}

if (problems.length > 0) {
  console.error('\nThe bundle cannot be shipped with these dependencies:');
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(`${externals.length} third-party packages, each resolvable and at one version.`);

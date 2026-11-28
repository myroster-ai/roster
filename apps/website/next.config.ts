import { join } from 'node:path';
import type { NextConfig } from 'next';

const config: NextConfig = {
  // The whole site is static files: `next build` writes them to `out/`, and
  // any static host can serve that folder. There is no server, no API route
  // and nothing that runs per request, which is the point for a project whose
  // pitch is that it collects nothing.
  output: 'export',

  // In a pnpm workspace Next guesses the file-tracing root by walking up for a
  // lockfile, finds the repo root, and prints a warning asking to be told. Say
  // it explicitly so the build is quiet and the guess can never change under us.
  outputFileTracingRoot: join(import.meta.dirname, '..', '..'),

  // `next dev` writes AGENTS.md and CLAUDE.md into the app on first run. Those
  // are framework boilerplate, not this repo's conventions, and a CLAUDE.md
  // silently outranks the ones already in the tree — so it is off rather than
  // gitignored, which would leave every contributor with two stray files.
  agentRules: false,
};

export default config;

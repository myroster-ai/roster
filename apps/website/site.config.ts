/**
 * Names and destinations used across the site, in one file.
 *
 * It lives at the app root rather than in the conventional `lib/` because the
 * repo's .gitignore ignores `lib/` outright as build output — a source file put
 * there is silently never committed.
 */

export const site = {
  name: 'Roster',
  domain: 'myroster.ai',
  url: 'https://myroster.ai',

  /** Reused as the manifest's own text and the footer line. */
  tagline: 'One roster for every account your agents use.',

  /** The <meta name="description">, and the text a link preview shows. */
  description:
    'Roster is an open-source, self-hosted MCP server. Give every account you own a name (work, personal, client) and let your AI assistant switch between them mid-conversation. Your tokens stay on your server and never reach the model.',
} as const;

const repo = 'https://github.com/myroster-ai/roster';

/**
 * Every destination off this site. The documentation lives in the repository,
 * next to the code it describes, so these are links into it rather than pages
 * here: one copy to keep true.
 */
export const links = {
  repo,
  releases: `${repo}/releases`,
  discussions: `${repo}/discussions`,
  issues: `${repo}/issues`,
  license: `${repo}/blob/main/LICENSE`,
  security: `${repo}/blob/main/SECURITY.md`,
  contributing: `${repo}/blob/main/CONTRIBUTING.md`,
  docs: `${repo}/tree/main/docs`,
  gettingStarted: `${repo}/blob/main/docs/getting-started.md`,
  clients: `${repo}/blob/main/docs/clients.md`,
  connectors: `${repo}/blob/main/docs/connectors.md`,
  deployment: `${repo}/blob/main/docs/deployment.md`,
  /** The Railway template: Roster and its Postgres, secrets generated. */
  railway: 'https://railway.com/deploy/roster-1',
  design: `${repo}/blob/main/docs/how-it-works.md`,
  limits: `${repo}/blob/main/docs/how-it-works.md#what-roster-does-not-protect-against`,
  passkeys: `${repo}/blob/main/docs/how-it-works.md#approving-with-a-passkey`,
} as const;

/** The image a link preview shows. One definition, used by every page. */
export const shareImage = {
  url: '/og-image.png',
  width: 1200,
  height: 630,
  alt: `${site.name}: ${site.tagline}`,
} as const;

# The Roster website

The landing page at [myroster.ai](https://myroster.ai): what Roster is, a
plain-language explanation of how it works, and links into the repository.

It is a static site. `next build` writes plain files to `out/`, and any static
host can serve that folder. There is no server, no API route, no form, no
cookie, no analytics, and nothing loaded from another origin; the fonts are
downloaded at build time and served from the site itself.

The documentation is not here. It lives in [`docs/`](../../docs), next to the
code it describes, and the site links to it.

## Working on it

From the repository root:

```sh
pnpm install
pnpm --filter @roster/website dev      # http://localhost:3000
pnpm --filter @roster/website build    # writes apps/website/out
```

To look at the built site the way a static host serves it:

```sh
npx serve apps/website/out
```

## What is where

| Path                        | What it is                                            |
| --------------------------- | ----------------------------------------------------- |
| `app/page.tsx`              | The home page                                         |
| `app/how-it-works/page.tsx` | Roster explained in plain language, and the questions |
| `app/privacy/page.tsx`      | The privacy policy, also linked from OAuth consent    |
| `app/not-found.tsx`         | The 404 page (`out/404.html`)                         |
| `app/sitemap.ts`            | `sitemap.xml`. Add new pages to the list in it        |
| `components/`               | Header and footer, the logo mark, the demo transcript |
| `site.config.ts`            | The site's name and address, and every outbound link  |
| `public/_headers`           | Response headers, read by the host                    |
| `app/globals.css`           | The brand colours and type, from `assets/brand`       |

## Rules for the text

Every sentence on the site has to be true of the code in this repository on the
day it ships.

- No testimonials, logos, user counts or "trusted by".
- Roster is self-hosted. Nothing may suggest that anyone but the reader holds
  their tokens.
- A connector is listed with its real limits, and something that is not built is
  described as not built.
- `app/how-it-works/page.tsx` says in plain words what
  [`docs/how-it-works.md`](../../docs/how-it-works.md) says precisely. If you
  change one, check the other.
- The tool lists on the home page mirror `packages/connectors/*`. Update them
  when a connector's tools change.

## Deploying

The site is deployed on [Cloudflare Pages](https://developers.cloudflare.com/pages/),
connected to this repository. Any static host works; these are the settings for
Pages.

| Setting                | Value                                 |
| ---------------------- | ------------------------------------- |
| Production branch      | `main`                                |
| Framework preset       | None                                  |
| Build command          | `pnpm --filter @roster/website build` |
| Build output directory | `apps/website/out`                    |
| Root directory         | leave empty (the repository root)     |

Environment variables, for both Production and Preview:

| Variable       | Value     | Why                                                 |
| -------------- | --------- | --------------------------------------------------- |
| `NODE_VERSION` | `22`      | The version the project is built and tested with    |
| `PNPM_VERSION` | `10.33.0` | Matches `packageManager` in the root `package.json` |

The root directory stays empty because this is a pnpm workspace with one
lockfile at the top; Pages installs the dependencies from there.

To build only when the site changes, set the build watch paths to include
`apps/website/*`, `pnpm-lock.yaml` and `assets/brand/*`.

### What the host has to do

If you deploy somewhere else, check these three things:

- **Serve `404.html` with a 404 status** for unknown paths. Pages does this
  because the file exists.
- **Serve `/how-it-works` from `how-it-works.html`**, and `/privacy` from
  `privacy.html`. Pages does. A host that does not needs `trailingSlash: true`
  in `next.config.ts`, which writes `how-it-works/index.html` instead.
- **Send the headers in `public/_headers`.** Pages and Workers static assets
  read that file. Elsewhere, configure the same headers in the host.

### The headers

`public/_headers` sets a Content-Security-Policy that allows only the site's own
origin, and the usual hardening headers.

`script-src` includes `'unsafe-inline'`. Next.js writes small inline scripts
into each page to start React, and a static file cannot carry a per-request
nonce. With no third-party origin allowed, no form and no user input reflected
anywhere, what this leaves open is narrow, but it is a known compromise and not
an oversight.

`style-src` includes it too, although the site as built has no inline styles. A
`style={…}` added to a component would work in development, where these headers
are not sent, and silently lose its styling in production. For a page with
nothing to steal, that trap costs more than the stricter rule buys.

To check a change against the real headers, build the site, serve `out/` with
them applied (`npx wrangler pages dev apps/website/out` does) and look for
refusals in the browser console.

`Strict-Transport-Security` deliberately leaves out `includeSubDomains`, so it
makes no promise about other hosts under the same domain.

The last two rules keep `*.pages.dev` preview addresses out of search results.

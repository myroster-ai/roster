# Roster brand assets

The mark is an `R` whose counter is lit: one closed letterform, with the aperture
filled in the accent colour. The counter carries the product's meaning — many
accounts, one of them active.

It was picked over five other directions for one property above all: it is a
**single closed shape**. That is what lets it knock out of any background, stamp,
embroider, export as one path, and stay legible at 16px without a separate
simplified icon. Alternatives that needed a background-coloured patch to separate
their parts, or a second drawing for small sizes, lost on exactly that.

The one thing this mark does **not** do is say "multi-agent" on its own. That is
a copy job — the words next to it have to carry it.

## Palette

| Token  | Hex       | Use                                                  |
| ------ | --------- | ---------------------------------------------------- |
| Ink    | `#0E1013` | Letterform on light, and every tile background       |
| Paper  | `#FBFAF8` | Letterform on dark                                   |
| Active | `#FF4A1C` | The lit counter. Never used for more than one thing  |
| Bench  | `#8A9099` | Supporting UI only — secondary text, inactive states |

`Active` means "this one is in play". If it starts appearing on borders, links
and hover states, the mark stops meaning anything.

## Typography

- **Archivo ExtraBold**, tracking `-3%` — wordmark and headings.
- **Inter** — body copy.
- **JetBrains Mono** — labels, metadata, anything code-adjacent.

The wordmark in `svg/lockup*.svg` is outlined, so nothing at runtime depends on
Archivo being available. Prefer the mark SVG plus live text for a site header
(better for selection, SEO and accessibility) and the baked lockup for images.

## Files

Everything except `source/` is generated. Do not hand-edit.

### `svg/` — the masters

| File                 | Use                                                             |
| -------------------- | --------------------------------------------------------------- |
| `mark.svg`           | Mark on light. viewBox cropped to the artwork; you set spacing. |
| `mark-inverse.svg`   | Mark on dark.                                                   |
| `mark-mono.svg`      | Single colour via `currentColor`. Counter reverts to a hole.    |
| `icon.svg`           | Rounded ink tile. This is `favicon.svg`.                        |
| `icon-light.svg`     | Rounded paper tile, for light-only contexts.                    |
| `icon-square.svg`    | Full-bleed square — source for `apple-touch-icon`.              |
| `icon-maskable.svg`  | Full-bleed, mark at 52% for the PWA maskable safe area.         |
| `lockup.svg`         | Mark + wordmark, on light.                                      |
| `lockup-inverse.svg` | Mark + wordmark, on dark.                                       |
| `og-image.svg`       | 1200×630 social card.                                           |

### `png/` — rasters

`favicon-{16,32,48}`, `icon-{192,512}`, `icon-light-512`,
`icon-maskable-512`, `apple-touch-icon` (180), `mark-512`,
`lockup-1024`, `lockup-inverse-1024`, `og-image` (1200×630).

`favicon.ico` sits at the root of this directory and packs 16/32/48.

## Clear space and minimum sizes

- **Clear space**: at least 25% of the mark's height on all four sides. For the
  lockup, use the mark's height.
- **Minimum size**: 16px for `icon.svg` (in a tile), 20px for the bare mark,
  90px wide for the lockup.
- Do not recolour the letterform, put the accent anywhere but the counter,
  outline it, add a shadow, or rebuild the lockup by setting live Archivo next to
  the mark at a guessed size — use `lockup.svg`.

## Using it on the website

There is no web app in this repo yet. When there is, copy `png/*`, `svg/icon.svg`
(as `favicon.svg`), `favicon.ico` and `site.webmanifest` to the public root, then:

```html
<link rel="icon" href="/favicon.ico" sizes="32x32" />
<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<link rel="manifest" href="/site.webmanifest" />
<meta name="theme-color" content="#0E1013" />

<meta property="og:image" content="https://myroster.ai/og-image.png" />
<meta property="og:image:width" content="1200" />
<meta property="og:image:height" content="630" />
<meta name="twitter:card" content="summary_large_image" />
```

`favicon.ico` is listed first and with `sizes` so browsers that understand SVG
take `favicon.svg` and older ones still find the `.ico`.

## Using it with MCP

The gateway serves the icons itself and advertises them on its MCP
`Implementation` record, so a client can show the mark beside "roster" in a list
of connected servers rather than a generic plug. See
`apps/gateway-server/src/brand.ts`.

Set `ROSTER_PUBLIC_URL` to the gateway's public origin — MCP icon `src` values
must be absolute, and the spec tells clients to distrust icons from anywhere but
the server's own domain, so the gateway will not guess. With it unset the server
advertises no icons and clients fall back to fetching `/favicon.ico`, which is
served either way.

```
ROSTER_PUBLIC_URL=https://roster.example.com
```

Icon metadata (`icons` on `Implementation`, with `src`/`mimeType`/`sizes`/`theme`)
landed in the 2025-11-25 spec and is supported by `@modelcontextprotocol/sdk`
≥1.30. Older clients ignore the field.

## Regenerating

```bash
pnpm run brand:build
```

Rewrites every file in `svg/` and `png/` plus `favicon.ico` from the geometry in
`scripts/build-brand-assets.mjs`. Outputs are committed so neither CI nor a
deploy has to run this.

Rasterising uses `qlmanage` and `sips`, so **regeneration is macOS-only**. That
was a deliberate trade against adding an image-processing dependency to a
server-side tree that has no other use for one; the committed PNGs mean it only
ever blocks whoever is editing the logo. The script asserts both the pixel
dimensions and the artwork's bounding box on every output, because `qlmanage`
fails silently — it will happily rescale or mis-centre a render and still hand
back exactly the size you asked for.

Every PNG is then re-encoded losslessly (`scripts/png.mjs`), which takes the
set from 154 kB to 94 kB. `qlmanage` compresses weakly and attaches metadata that
means nothing for a flat sRGB logo, so the build re-deflates at maximum effort,
drops the metadata, and switches to a palette where the image needs ≤256 colours
and that comes out smaller. Both sides are decoded to RGBA and compared before
anything is written, so a bug in the encoder fails the build rather than quietly
corrupting an asset. Re-choosing scanline filters was measured and gained nothing
on this artwork, so it is not attempted.

Sizes, for reference — what actually crosses the wire is the gzipped column:

| Asset            |    Raw |   Gzip | Notes                         |
| ---------------- | -----: | -----: | ----------------------------- |
| `favicon.ico`    |  589 B |  530 B | 16/32/48, the only hot path   |
| `svg/icon.svg`   |  577 B |  383 B | modern favicon                |
| `svg/mark.svg`   |  471 B |  320 B |                               |
| `svg/lockup.svg` | 6.4 kB | 2.7 kB | carries the outlined wordmark |
| `png/icon-512`   |  11 kB | 9.8 kB | PWA, fetched at install       |
| `png/og-image`   |  18 kB |  14 kB | social crawlers, fetched once |

The SVGs are left as generated: the ones on a hot path are already a few hundred
bytes, and the only large one is the outlined wordmark, which is irreducible
without altering the letterforms.

### Regenerating the wordmark

`source/wordmark-outlined.svg` is the only input that cannot be derived, and it
is the one thing here that still needs Figma (Archivo is not installed locally).
To rebuild it: set "Roster" in Archivo ExtraBold at `-3%` tracking, flatten it to
a vector, export as SVG, strip the background `<rect>`, and set
`fill="currentColor"` on the root. Then `pnpm run brand:build`.

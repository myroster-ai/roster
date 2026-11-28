import type { Metadata, Viewport } from 'next';
import { Archivo, Inter, JetBrains_Mono } from 'next/font/google';
import { shareImage, site } from '@/site.config';
import './globals.css';

/*
 * The three brand faces, self-hosted by next/font at build time. Loading them
 * from fonts.googleapis.com at runtime would put a third-party request on the
 * critical path of a page whose entire pitch is that it does not leak anything.
 *
 * Archivo is fetched at 800 only — the brand uses it for the wordmark and
 * headings and nothing else, so the other nine weights would be dead bytes.
 */
const archivo = Archivo({
  subsets: ['latin'],
  weight: ['800'],
  variable: '--font-archivo',
  display: 'swap',
});

const inter = Inter({
  subsets: ['latin'],
  variable: '--font-inter',
  display: 'swap',
});

// No `weight`: JetBrains Mono is a variable font, and asking for it that way
// fetches one file per subset. Listing 400 and 500 made Google return the same
// file under both weights, which the build rejects.
const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  variable: '--font-jetbrains-mono',
  display: 'swap',
});

const title = 'Roster: every account, one self-hosted MCP server';

export const metadata: Metadata = {
  // Required for the relative image paths below to become absolute in the OG
  // tags; crawlers reject relative ones.
  metadataBase: new URL(site.url),
  title: { default: title, template: `%s · ${site.name}` },
  description: site.description,
  applicationName: site.name,
  // No canonical here: a value set in the root layout is inherited by every
  // page, which would tell search engines that each of them is the home page.
  // Each page states its own.
  manifest: '/site.webmanifest',
  icons: {
    // .ico first and with an explicit size, per assets/brand/README.md: browsers
    // that understand SVG take the SVG, and older ones still find the .ico.
    icon: [
      { url: '/favicon.ico', sizes: '32x32' },
      { url: '/icon.svg', type: 'image/svg+xml' },
    ],
    apple: '/apple-touch-icon.png',
  },
  openGraph: {
    type: 'website',
    url: site.url,
    siteName: site.name,
    title,
    description: site.description,
    images: [shareImage],
  },
  twitter: {
    card: 'summary_large_image',
    title,
    description: site.description,
    images: [shareImage.url],
  },
};

export const viewport: Viewport = {
  // Ink, matching site.webmanifest's theme_color — otherwise mobile Safari
  // paints its chrome white above a black page.
  themeColor: '#0E1013',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${archivo.variable} ${inter.variable} ${jetbrainsMono.variable}`}>
      <body className="bg-ink text-paper">{children}</body>
    </html>
  );
}

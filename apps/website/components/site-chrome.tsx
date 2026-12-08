import Link from 'next/link';
import { RosterMark } from '@/components/mark';
import { links, site } from '@/site.config';

/** The header and footer every page shares. */

export function SkipLink() {
  return (
    <a
      href="#main"
      className="sr-only focus:not-sr-only focus:absolute focus:top-4 focus:left-4 focus:z-50 focus:rounded-lg focus:bg-ink focus:px-4 focus:py-2 focus:text-paper"
    >
      Skip to content
    </a>
  );
}

export function SiteHeader() {
  return (
    <header className="sticky top-0 z-40 border-b border-hairline bg-paper/85 backdrop-blur">
      <div className="mx-auto flex max-w-6xl items-center justify-between gap-6 px-6 py-4">
        <Link href="/" className="flex items-center gap-2.5">
          <RosterMark className="h-6 w-auto text-ink" />
          {/* Live text beside the mark rather than the baked lockup, per the
              brand guide: selectable, searchable, and it scales with the type. */}
          <span className="font-display text-lg font-extrabold tracking-[-0.03em]">
            {site.name}
          </span>
        </Link>

        <nav aria-label="Main" className="flex items-center gap-5 text-sm text-ink/65 sm:gap-7">
          <Link href="/how-it-works" className="hidden transition-colors hover:text-ink sm:inline">
            How it works
          </Link>
          <Link href="/#security" className="hidden transition-colors hover:text-ink sm:inline">
            Security
          </Link>
          <a href={links.docs} className="transition-colors hover:text-ink">
            Docs
          </a>
          <a
            href={links.repo}
            className="rounded-lg border border-hairline px-3 py-1.5 text-ink transition-colors hover:border-ink"
          >
            GitHub
          </a>
        </nav>
      </div>
    </header>
  );
}

const footerGroups = [
  {
    title: 'Project',
    items: [
      { label: 'Source on GitHub', href: links.repo },
      { label: 'Releases', href: links.releases },
      { label: 'Licence (Apache-2.0)', href: links.license },
      { label: 'Privacy', href: '/privacy' },
    ],
  },
  {
    title: 'Use it',
    items: [
      { label: 'Getting started', href: links.gettingStarted },
      { label: 'Documentation', href: links.docs },
      { label: 'Connectors', href: links.connectors },
    ],
  },
  {
    title: 'Take part',
    items: [
      { label: 'Discussions', href: links.discussions },
      { label: 'Contributing', href: links.contributing },
      { label: 'Report a security problem', href: links.security },
    ],
  },
];

export function SiteFooter() {
  return (
    <footer className="border-t border-hairline">
      <div className="mx-auto max-w-6xl px-6 py-12">
        <div className="grid gap-10 sm:grid-cols-[1.4fr_repeat(3,1fr)]">
          <div>
            <span className="flex items-center gap-2.5">
              <RosterMark className="h-5 w-auto text-ink" />
              <span className="font-display font-extrabold tracking-[-0.03em]">{site.name}</span>
            </span>
            <p className="mt-3 max-w-xs text-sm leading-relaxed text-ink/65">{site.tagline}</p>
          </div>

          {footerGroups.map((group) => (
            <div key={group.title}>
              <p className="font-mono text-xs tracking-[0.12em] text-ink/65 uppercase">
                {group.title}
              </p>
              <ul className="mt-4 space-y-2.5 text-sm">
                {group.items.map((item) => (
                  <li key={item.label}>
                    <a href={item.href} className="text-ink/65 transition-colors hover:text-ink">
                      {item.label}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <div className="mt-12 space-y-2 border-t border-hairline pt-6 text-xs leading-relaxed text-ink/65">
          <p>
            © {new Date().getFullYear()} The Roster Authors. Released under the Apache License 2.0.
          </p>
          {/* True of this site as built: no script from anyone else, fonts
              served from here, no form, no cookie. Keep it true or delete it. */}
          <p>This site sets no cookies and loads nothing from third parties.</p>
          <p>
            Linear, Cloudflare, Craft, Notion, ClickUp, Stacklist and Gmail are trademarks of their
            owners. Roster is an independent project and is not affiliated with or endorsed by them.
          </p>
        </div>
      </div>
    </footer>
  );
}

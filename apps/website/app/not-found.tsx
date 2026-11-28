import type { Metadata } from 'next';
import Link from 'next/link';
import { SiteFooter, SiteHeader, SkipLink } from '@/components/site-chrome';
import { links } from '@/site.config';

/*
 * The static build writes this to 404.html. That file does two jobs on a static
 * host: it is what a wrong address shows, and its presence is what stops the
 * host from treating the site as a single-page app and answering every unknown
 * path with the home page and a 200.
 */

export const metadata: Metadata = { title: 'Page not found' };

export default function NotFound() {
  return (
    <>
      <SkipLink />
      <SiteHeader />

      <main id="main" className="mx-auto max-w-3xl px-6 py-24 sm:py-32">
        <p className="font-mono text-xs tracking-[0.12em] text-bench uppercase">404</p>
        <h1 className="mt-5 text-[2.4rem] leading-[1.05] sm:text-5xl">Nothing at this address.</h1>
        <p className="mt-6 max-w-xl text-lg leading-relaxed text-bench">
          The page may have moved, or the link may be wrong. The documentation lives in the
          repository now, next to the code.
        </p>
        <div className="mt-9 flex flex-wrap items-center gap-3">
          <Link
            href="/"
            className="rounded-lg bg-paper px-5 py-3 text-sm font-medium text-ink transition-opacity hover:opacity-90"
          >
            Go to the home page
          </Link>
          <a
            href={links.docs}
            className="rounded-lg border border-hairline px-5 py-3 text-sm font-medium text-paper transition-colors hover:border-paper"
          >
            Open the documentation
          </a>
        </div>
      </main>

      <SiteFooter />
    </>
  );
}

import type { Metadata } from 'next';
import { SiteFooter, SiteHeader, SkipLink } from '@/components/site-chrome';
import { links, shareImage, site } from '@/site.config';

/*
 * The privacy policy, for the software and for this site.
 *
 * Every claim here has to be true of the code in this repository, the same rule
 * as the rest of the site: what a Roster stores is docs/how-it-works.md ("The
 * parts", "How tokens are stored"), and what the site loads is public/_headers.
 * The OAuth consent screen of anyone who runs Roster with Gmail can link here,
 * so the Google section describes the Gmail connector as built: its scopes and
 * its nine tools.
 */

const title = 'Privacy';
const description =
  'What Roster stores, what it does not, who holds it, and what this website collects. Roster is self-hosted, so the people who write it never receive your data.';

export const metadata: Metadata = {
  title,
  description,
  alternates: { canonical: '/privacy' },
  // A page's openGraph replaces the layout's rather than merging with it, so
  // the fields that do not change are repeated here.
  openGraph: {
    type: 'article',
    url: '/privacy',
    siteName: site.name,
    title,
    description,
    images: [shareImage],
  },
  twitter: { card: 'summary_large_image', title, description, images: [shareImage.url] },
};

export default function Privacy() {
  return (
    <>
      <SkipLink />
      <SiteHeader />

      <main id="main">
        <article className="mx-auto max-w-3xl px-6 pt-16 pb-20 sm:pt-24 sm:pb-28">
          <p className="font-mono text-xs tracking-[0.12em] text-ink/65 uppercase">
            Last updated 1 December 2026
          </p>
          <h1 className="mt-5 text-[2.4rem] leading-[1.05] sm:text-5xl">Privacy</h1>
          <p className="mt-6 text-lg leading-relaxed text-ink/65">
            Roster is software you run yourself. This page covers what a running Roster stores, who
            holds it, how it treats data from Google, and what this website collects.
          </p>

          <Section title="The people who write Roster receive nothing">
            <P>
              There is no Roster service and no account with us. A running Roster reports nothing
              back: no usage statistics, no error reports and no check for updates. Whatever it
              stores stays in the database of whoever runs it.
            </P>
          </Section>

          <Section title="What a Roster stores">
            <P>For each account you connect, it stores:</P>
            <ul className="mt-5 space-y-3.5">
              <Item>which app it is, and the name you gave it, such as work or personal;</Item>
              <Item>the account’s email address or name, so you can tell your accounts apart;</Item>
              <Item>the permissions the app granted;</Item>
              <Item>
                the sign-in the app issued, encrypted with a key that is kept outside the database.
              </Item>
            </ul>
            <P>
              It does not store what you read or write through it. Issues, pages, messages and mail
              pass through on their way to your assistant and are not kept. Its logs record events
              such as startup and failed sign-ins, not the content of your requests, and anything
              shaped like a credential is removed before a line is written.
            </P>
            <P>
              When you disconnect an account, Roster deletes its copy of the sign-in and asks the
              app to withdraw it, where the app offers a way to. You can also withdraw Roster’s
              access at any time in the app’s own settings.
            </P>
          </Section>

          <Section title="Who holds it">
            <P>
              The person or organisation that runs the Roster you connect to. If you run it
              yourself, that is you. If your team or company runs it, they hold its database and its
              master key, and questions about your data go to them.
            </P>
            <P>
              The results of your requests go to the AI assistant you use with Roster, such as
              Claude or Cursor. What happens to them there is covered by that assistant’s own terms.
            </P>
          </Section>

          <Section title="Data from Google">
            <P>When you connect a Gmail account, Roster asks Google for permission to:</P>
            <ul className="mt-5 space-y-3.5">
              <Item>see your email address, to label the account;</Item>
              <Item>read your mail and labels;</Item>
              <Item>create, change and delete drafts.</Item>
            </ul>
            <P>
              Google’s permission for drafts also covers sending, because Google has no narrower
              one. Roster has no tool that sends, deletes, archives or changes mail; the only
              changes it can make are to drafts: creating, changing or deleting one. It asks you
              before each, unless you have chosen to trust that account.
            </P>
            <P>
              Roster uses Gmail data only to answer the requests you make through your assistant. It
              does not store your mail, sell it, use it for advertising or use it to train AI
              models, and nobody reads it on Roster’s behalf.
            </P>
          </Section>

          <Section title="This website">
            <P>
              myroster.ai is a set of static pages. It sets no cookies, has no analytics, no forms
              and no accounts, and loads nothing from anyone else: the fonts are served from the
              site itself. It is hosted on Cloudflare Pages, which, like any web host, receives the
              usual details of each request, such as the IP address and browser, in order to serve
              the page.
            </P>
          </Section>

          <Section title="Questions">
            <P>
              Ask in the project’s <A href={links.discussions}>discussions</A>. To report a security
              problem, follow <A href={links.security}>the security policy</A>.
            </P>
          </Section>
        </article>
      </main>

      <SiteFooter />
    </>
  );
}

/* ------------------------------------------------------------------ pieces */

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-16">
      <h2 className="text-2xl sm:text-3xl">{title}</h2>
      {children}
    </section>
  );
}

function P({ children }: { children: React.ReactNode }) {
  return <p className="mt-5 leading-relaxed text-ink/65">{children}</p>;
}

function A({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} className="text-ink underline underline-offset-4">
      {children}
    </a>
  );
}

function Item({ children }: { children: React.ReactNode }) {
  return (
    <li className="grid grid-cols-[1rem_1fr] gap-x-2 leading-relaxed text-ink/65">
      <span aria-hidden="true">·</span>
      <span>{children}</span>
    </li>
  );
}

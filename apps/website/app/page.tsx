import type { Metadata } from 'next';
import Link from 'next/link';
import { HowSteps } from '@/components/how-steps';
import { Lineup } from '@/components/lineup';
import { SiteFooter, SiteHeader, SkipLink } from '@/components/site-chrome';
import { ApprovalPrompt } from '@/components/transcript';
import { links } from '@/site.config';

/*
 * COPY RULES for this page. Every sentence has to be true of the code in this
 * repository on the day it ships:
 *
 *  - No testimonials, logos, user counts, awards or "trusted by".
 *  - Roster is self-hosted and there is no hosted service. Nothing here may
 *    suggest that anyone but the reader holds their tokens.
 *  - Connectors are listed with their real limits: Gmail is read-and-draft and
 *    needs an OAuth client of the reader's own, and the card says so. Anything
 *    not built sits under a heading that says so.
 *  - The mark cannot say "many accounts, one active" on its own — the brand
 *    guide says so explicitly. That is this page's central job, so the headline
 *    and the lineup card both state it.
 *  - Short. One idea per section, a sentence or two each; the docs hold the
 *    rest, and every section links to them.
 */

export const metadata: Metadata = { alternates: { canonical: '/' } };

export default function Home() {
  return (
    <>
      <SkipLink />
      <SiteHeader />

      <main id="main">
        <Hero />
        <WorksWith />
        <HowItWorks />
        <Writes />
        <Security />
        <Connectors />
        <QuickStart />
        <OpenSource />
      </main>

      <SiteFooter />
    </>
  );
}

const primaryButton =
  'inline-flex items-center rounded-full bg-ink px-6 py-3 text-sm font-medium text-paper transition-transform hover:-translate-y-0.5';
const secondaryButton =
  'inline-flex items-center rounded-full border border-ink px-6 py-3 text-sm font-medium text-ink transition-colors hover:bg-ink hover:text-paper';
const textLink = 'font-medium text-ink underline decoration-1 underline-offset-4';

function Eyebrow({ children }: { children: React.ReactNode }) {
  return (
    <p className="font-mono text-[11px] tracking-[0.16em] text-ink/65 uppercase">{children}</p>
  );
}

/* -------------------------------------------------------------------- hero */

function Hero() {
  return (
    <section className="relative overflow-hidden">
      <div aria-hidden="true" className="ruled pointer-events-none absolute inset-0" />
      <div className="relative mx-auto grid max-w-6xl items-center gap-14 px-6 pt-14 pb-20 sm:pt-20 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)] lg:gap-16 lg:pb-28">
        <div>
          <Eyebrow>Open source · self-hosted MCP server</Eyebrow>

          <h1 className="display-condensed mt-6 text-[2.9rem] sm:text-[4.8rem] lg:text-[4.2rem] xl:text-[5.2rem]">
            <span className="block whitespace-nowrap">Every account.</span>
            <span className="block whitespace-nowrap">One assistant.</span>
          </h1>

          <p className="mt-7 max-w-md text-lg leading-relaxed text-ink/75">
            Name your accounts <b className="font-semibold text-ink">work</b>,{' '}
            <b className="font-semibold text-ink">personal</b>,{' '}
            <b className="font-semibold text-ink">freelance</b>, and just say which one. Your tokens
            stay on your server, never with the model.
          </p>

          <div className="mt-9 flex flex-wrap items-center gap-3">
            <a href={links.railway} className={primaryButton}>
              Deploy on Railway
            </a>
            <a href={links.gettingStarted} className={secondaryButton}>
              Run it yourself
            </a>
          </div>
          <p className="mt-4 max-w-md text-sm text-ink/65">
            One click: Roster and its database on your own Railway account, in about two minutes. Or
            run it with Docker.{' '}
            <a href={links.repo} className={textLink}>
              View on GitHub
            </a>
          </p>
        </div>

        <Lineup />
      </div>
    </section>
  );
}

/* -------------------------------------------------------------- works with */

const clients = ['Claude Code', 'Claude desktop & web', 'ChatGPT', 'Cursor', 'VS Code'];

function WorksWith() {
  return (
    <section aria-label="Works with" className="border-y border-ink bg-ink text-paper">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-8 gap-y-2 px-6 py-4">
        <span className="font-mono text-[11px] tracking-[0.16em] text-bench uppercase">
          Works with
        </span>
        <ul className="m-0 flex list-none flex-wrap gap-x-6 gap-y-1 p-0 text-sm">
          {clients.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
        <a
          href={links.clients}
          className="ml-auto text-sm text-bench underline underline-offset-4 hover:text-paper"
        >
          Any MCP client
        </a>
      </div>
    </section>
  );
}

/* ----------------------------------------------------------- how it works */

function HowItWorks() {
  return (
    <section id="how" className="scroll-mt-16">
      <div className="mx-auto max-w-6xl px-6 py-24 sm:py-28">
        <Eyebrow>How it works</Eyebrow>
        <h2 className="display-condensed mt-5 text-5xl sm:text-6xl">Three moves.</h2>

        <HowSteps />

        <p className="mt-12 text-ink/70">
          New to this?{' '}
          <Link href="/how-it-works" className={textLink}>
            Roster in plain language
          </Link>
        </p>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ writes */

function Writes() {
  return (
    <section className="border-t border-hairline bg-surface">
      <div className="mx-auto grid max-w-6xl items-center gap-14 px-6 py-24 sm:py-28 lg:grid-cols-2">
        <div>
          <Eyebrow>Writes</Eyebrow>
          <h2 className="display-condensed mt-5 text-5xl sm:text-6xl">
            Nothing changes until you say so.
          </h2>
          <p className="mt-6 max-w-md text-lg leading-relaxed text-ink/75">
            Before every write, you see the account and exactly what will be written. Decline, or no
            answer, means no. An account your agents work in can be trusted once instead, until you
            take it back.
          </p>
          <p className="mt-4 max-w-md text-lg leading-relaxed text-ink/75">
            Add a passkey, and every change is approved on Roster’s own page with Touch ID, Face ID
            or a security key: a step no assistant can take for you, even one that can read your
            Roster token.
          </p>
        </div>
        <ApprovalPrompt />
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------- security */

/** Each fact is traceable to the code; the full list and the limits are in the docs. */
const guarantees = [
  {
    title: 'Never shown to the model',
    body: 'A token is decrypted in memory for one call. No tool returns it, and logs and errors are scrubbed.',
  },
  {
    title: 'Encrypted at rest',
    body: 'One key per token, wrapped by a master key that is never in the database.',
  },
  {
    title: 'Kept apart',
    body: 'Each person’s accounts are separated by row-level security, in Postgres itself.',
  },
  {
    title: 'Signed releases',
    body: 'Images ship with an SBOM and build provenance. No telemetry, no update check.',
  },
];

function Security() {
  return (
    <section id="security" className="scroll-mt-16 border-t border-hairline">
      <div className="mx-auto max-w-6xl px-6 py-24 sm:py-28">
        <Eyebrow>Security</Eyebrow>
        <h2 className="display-condensed mt-5 max-w-3xl text-5xl sm:text-6xl">
          Your keys never meet the model.
        </h2>

        <div className="mt-14 grid gap-px overflow-hidden rounded-2xl border border-hairline bg-hairline sm:grid-cols-2">
          {guarantees.map((g) => (
            <div key={g.title} className="bg-paper p-7 sm:p-8">
              <h3 className="text-xl">{g.title}</h3>
              <p className="mt-2 leading-relaxed text-ink/70">{g.body}</p>
            </div>
          ))}
        </div>

        <p className="mt-8 text-ink/70">
          <a href={links.limits} className={textLink}>
            What it does not protect against
          </a>
          <span className="mx-3 text-ink/30">/</span>
          <a href={links.security} className={textLink}>
            Report a problem privately
          </a>
        </p>
      </div>
    </section>
  );
}

/* -------------------------------------------------------------- connectors */

/** Keep each in step with its package under packages/connectors. */
const connectors = [
  {
    name: 'Linear',
    status: 'Ready',
    body: 'Issues, projects, milestones, initiatives, cycles, updates and documents.',
    note: 'Nothing to set up.',
    tools: 40,
  },
  {
    name: 'Cloudflare',
    status: 'Ready',
    body: 'The whole API: reads, and changes you approve.',
    note: 'Nothing to set up.',
    tools: 4,
  },
  {
    name: 'Craft',
    status: 'Ready',
    body: 'Documents, tasks and search, one space per name.',
    note: 'Nothing to set up.',
    tools: 2,
  },
  {
    name: 'Notion',
    status: 'Ready',
    body: 'Pages, databases, comments, meeting notes and calendar, one workspace per name.',
    note: 'Nothing to set up.',
    tools: 56,
  },
  {
    name: 'ClickUp',
    status: 'Ready',
    body: 'Tasks, docs, chat and time tracking, one login per name.',
    note: 'Nothing to set up.',
    tools: 66,
  },
  {
    name: 'Stacklist',
    status: 'Ready',
    body: 'Stacks, cards, articles, profiles, workspaces, pages and personas, one login per name.',
    note: 'Nothing to set up.',
    tools: 57,
  },
  {
    name: 'Gmail',
    status: 'Ready',
    body: 'Read mail and write drafts. It cannot send, or delete mail.',
    note: 'Needs a Google OAuth client of your own. Personal Gmail accounts reconnect weekly.',
    tools: 9,
  },
];

const planned = ['Atlassian'];

function Connectors() {
  return (
    <section id="connectors" className="scroll-mt-16 border-t border-hairline">
      <div className="mx-auto max-w-6xl px-6 py-24 sm:py-28">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div>
            <Eyebrow>Connectors</Eyebrow>
            <h2 className="display-condensed mt-5 text-5xl sm:text-6xl">On the roster.</h2>
          </div>
          <a href={links.connectors} className={textLink}>
            Setup and limits for each
          </a>
        </div>

        {/* Columns, not boxes: one strong rule on top, hairlines only between
            neighbours (stacked on a phone, then two, then three to a row). A
            row after the first gets a hairline on top; a column after the
            first, a hairline on its left. */}
        <div className="mt-14 grid border-t-2 border-b border-t-ink border-b-hairline sm:grid-cols-2 lg:grid-cols-3">
          {connectors.map((c, i) => (
            <div
              key={c.name}
              className={[
                'flex flex-col border-hairline pt-6 pb-10',
                i > 0 ? 'border-t' : '',
                i < 2 ? 'sm:border-t-0' : 'sm:border-t',
                i % 2 === 1 ? 'sm:border-l sm:pl-7' : 'sm:border-l-0 sm:pr-7 sm:pl-0',
                i < 3 ? 'lg:border-t-0' : 'lg:border-t',
                i % 3 === 0 ? 'lg:border-l-0 lg:pl-0' : 'lg:border-l lg:pl-7',
                i % 3 === 2 ? 'lg:pr-0' : 'lg:pr-7',
              ].join(' ')}
            >
              <p className="flex items-center gap-2 font-mono text-[11px] tracking-[0.14em] text-ink uppercase">
                <span aria-hidden="true" className="h-2 w-2 rounded-full bg-active" />
                {c.status}
              </p>
              <h3 className="mt-5 text-3xl">{c.name}</h3>
              <p className="mt-3 text-lg leading-snug">{c.body}</p>
              <p className="mt-1 text-sm text-ink/65">{c.note}</p>
              <p className="mt-auto pt-8 font-mono text-[12px] text-ink/65">{c.tools} tools</p>
            </div>
          ))}
        </div>

        <p className="mt-6 text-sm text-ink/65">
          Planned, not built: {planned.join(', ')}.{' '}
          <a href={links.discussions} className={textLink}>
            Ask for one
          </a>{' '}
          or{' '}
          <a href={links.contributing} className={textLink}>
            write it
          </a>
          .
        </p>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------- quick start */

/**
 * The same commands as the README, so a visitor can judge how much work
 * "self-hosted" means. The guide it links to is the one kept complete.
 */
const quickStart = [
  {
    comment: '# Get the Compose file',
    lines: [
      'mkdir roster && cd roster',
      `curl -fsSLO ${links.repo}/releases/latest/download/compose.yaml`,
    ],
  },
  { comment: '# Generate the secrets into .env (five lines, in the guide)', lines: [] },
  {
    comment: '# Make your token, then start',
    lines: ['docker run --rm ghcr.io/myroster-ai/roster token alice', 'docker compose up -d'],
  },
  {
    comment: '# Add it to your assistant',
    lines: [
      'claude mcp add --transport http roster http://127.0.0.1:8080/mcp \\',
      '  --header "Authorization: Bearer rst_…"',
    ],
  },
];

function QuickStart() {
  return (
    <section id="start" className="scroll-mt-16 border-t border-hairline">
      <div className="mx-auto grid max-w-6xl items-center gap-14 px-6 py-24 sm:py-28 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]">
        <div>
          <Eyebrow>Self-hosted</Eyebrow>
          <h2 className="display-condensed mt-5 text-5xl sm:text-6xl">Yours, on your machine.</h2>
          <p className="mt-6 max-w-md text-lg leading-relaxed text-ink/75">
            Docker is all you need, or one click on your own Railway account. There is no hosted
            Roster and no account to make with us: you run it, and you hold the keys.
          </p>
          <div className="mt-9 flex flex-wrap items-center gap-5">
            <a href={links.gettingStarted} className={primaryButton}>
              Read the guide
            </a>
            <a href={links.railway} className={secondaryButton}>
              Deploy on Railway
            </a>
            <a href={links.deployment} className={textLink}>
              Put it on a server
            </a>
          </div>
        </div>

        <div className="min-w-0 overflow-hidden rounded-2xl bg-ink text-paper shadow-[8px_8px_0_0_var(--color-bench)]">
          <div className="flex items-center gap-1.5 border-b border-paper/10 px-4 py-3">
            <span className="h-2.5 w-2.5 rounded-full bg-paper/20" />
            <span className="h-2.5 w-2.5 rounded-full bg-paper/20" />
            <span className="h-2.5 w-2.5 rounded-full bg-paper/20" />
          </div>
          <pre className="m-0 overflow-x-auto p-5 font-mono text-[13px] leading-relaxed sm:p-6">
            <code>
              {quickStart.map((block, i) => (
                <span key={block.comment} className="block">
                  {i > 0 && '\n'}
                  <span className="text-bench">{block.comment}</span>
                  {'\n'}
                  {block.lines.map((line) => (
                    <span key={line}>
                      {line}
                      {'\n'}
                    </span>
                  ))}
                </span>
              ))}
            </code>
          </pre>
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------- open source */

function OpenSource() {
  return (
    <section id="open-source" className="scroll-mt-16 border-t border-ink">
      <div className="mx-auto max-w-6xl px-6 py-24 text-center sm:py-32">
        <h2 className="display-condensed mx-auto max-w-4xl text-6xl sm:text-8xl">
          <span className="block">Open source.</span>
          <span className="block">And early.</span>
        </h2>
        <p className="mx-auto mt-7 max-w-xl text-lg leading-relaxed text-ink/75">
          Apache-2.0, pre-1.0, built in the open. No paid tier and nothing to buy.
        </p>
        <div className="mt-10 flex flex-wrap items-center justify-center gap-3">
          <a href={links.repo} className={primaryButton}>
            Star it on GitHub
          </a>
          <a href={links.discussions} className={secondaryButton}>
            Join the discussion
          </a>
          <a href={links.contributing} className={secondaryButton}>
            Contribute
          </a>
        </div>
      </div>
    </section>
  );
}

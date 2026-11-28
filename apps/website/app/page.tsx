import type { Metadata } from 'next';
import Link from 'next/link';
import { SiteFooter, SiteHeader, SkipLink } from '@/components/site-chrome';
import { Transcript } from '@/components/transcript';
import { links } from '@/site.config';

/*
 * COPY RULES for this page. Every sentence has to be true of the code in this
 * repository on the day it ships:
 *
 *  - No testimonials, logos, user counts, awards or "trusted by".
 *  - Roster is self-hosted and there is no hosted service. Nothing here may
 *    suggest that anyone but the reader holds their tokens.
 *  - Connectors are listed with their real limits. Gmail depends on a Google
 *    developer preview, and the card says so. Anything not built sits under a
 *    heading that says so, in the future tense.
 *  - The mark cannot say "many accounts, one active" on its own — the brand
 *    guide says so explicitly. That is this page's central job, so the headline,
 *    the subhead and the demo all state it in different words.
 */

export const metadata: Metadata = { alternates: { canonical: '/' } };

export default function Home() {
  return (
    <>
      <SkipLink />
      <SiteHeader />

      <main id="main">
        <Hero />
        <HowItWorks />
        <Security />
        <Connectors />
        <QuickStart />
        <OpenSource />
      </main>

      <SiteFooter />
    </>
  );
}

/* -------------------------------------------------------------------- hero */

function Hero() {
  return (
    <section className="mx-auto max-w-6xl px-6 pt-16 pb-20 sm:pt-24 sm:pb-28">
      <div className="grid items-start gap-14 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] lg:gap-16">
        <div>
          <p className="font-mono text-xs tracking-[0.12em] text-bench uppercase">
            Open source · self-hosted MCP server
          </p>

          <h1 className="mt-5 text-[2.6rem] leading-[1.05] sm:text-6xl">
            Same app, every account. Just say which one.
          </h1>

          <p className="mt-6 max-w-xl text-lg leading-relaxed text-bench">
            Give each account a name: <span className="text-paper">work</span>,{' '}
            <span className="text-paper">personal</span>,{' '}
            <span className="text-paper">client-acme</span>. Your AI assistant uses the one you
            name. No signing in and out, and no token near the model.
          </p>

          <div className="mt-9 flex flex-wrap items-center gap-3">
            {/* Paper on ink, not the accent: the brand keeps the accent for
                "this account is in play" and nothing else. */}
            <a
              href={links.gettingStarted}
              className="rounded-lg bg-paper px-5 py-3 text-sm font-medium text-ink transition-opacity hover:opacity-90"
            >
              Get started
            </a>
            <a
              href={links.repo}
              className="rounded-lg border border-hairline px-5 py-3 text-sm font-medium text-paper transition-colors hover:border-paper"
            >
              View on GitHub
            </a>
          </div>

          <p className="mt-6 max-w-xl text-sm leading-relaxed text-bench">
            You run it, on your own machine or server. There is no hosted service and no account to
            create: the tokens it holds never leave your hands.
          </p>
        </div>

        <Transcript />
      </div>
    </section>
  );
}

/* ----------------------------------------------------------- how it works */

const steps = [
  {
    title: 'Run it yourself',
    body: 'One container and a Postgres database, started with Docker Compose. It listens on your machine only until you decide otherwise.',
  },
  {
    title: 'Connect once, name it',
    body: 'Approve each account on the app’s own sign-in page and pick a name for it. Two accounts of the same app are told apart by the provider’s account id, not by email.',
  },
  {
    title: 'Point your assistant at Roster',
    body: 'One MCP server instead of one per account. Every tool takes an account, so each call says which one it means.',
  },
  {
    title: 'Roster forwards the call',
    body: 'It attaches the right credential and hands the call to the app’s own official MCP server. The answer passes back through; nothing is stored.',
  },
];

function HowItWorks() {
  return (
    <section id="how" className="scroll-mt-16 border-t border-hairline">
      <div className="mx-auto max-w-6xl px-6 py-20 sm:py-24">
        <h2 className="text-3xl sm:text-4xl">How it works</h2>

        <ol className="mt-12 grid gap-px overflow-hidden rounded-xl border border-hairline bg-hairline sm:grid-cols-2">
          {steps.map((s, i) => (
            <li key={s.title} className="bg-ink p-6 sm:p-7">
              <p className="font-mono text-xs text-bench">Step {i + 1}</p>
              <h3 className="mt-3 text-lg">{s.title}</h3>
              <p className="mt-2.5 text-sm leading-relaxed text-bench">{s.body}</p>
            </li>
          ))}
        </ol>

        <p className="mt-8 text-sm text-bench">
          Not a developer, or want the whole picture first?{' '}
          <Link href="/how-it-works" className="text-paper underline underline-offset-4">
            Roster explained in plain language
          </Link>
          .
        </p>
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------- security */

/**
 * Written as a spec sheet, not as prose: every line is a fact traceable to
 * something in the repo, and a reader scanning for "does it leak my token"
 * should not have to read a paragraph to find out.
 */
const guarantees = [
  {
    label: 'token → model',
    body: 'Never. Decrypted in memory for one call, and no tool returns it. Logs, errors and results all pass through redaction, and the tests plant a token to check that it cannot get through.',
  },
  {
    label: 'at rest',
    body: 'Envelope-encrypted, one key per token, wrapped by a master key that is never in the database: in your server’s environment, or in Google Cloud KMS. A database dump is not a set of credentials.',
  },
  {
    label: 'writes',
    body: 'Stop and ask the person, naming the account. Decline, cancel, a dropped connection, or a client that cannot show a prompt all mean refuse.',
  },
  {
    label: 'sign-in',
    body: 'One API token per person. Only hashes are kept in the configuration, and Roster refuses to start in any setup where it could be reached without one.',
  },
  {
    label: 'separation',
    body: 'Each person’s accounts are kept apart by Postgres row-level security, in the database itself. The gateway’s database role cannot delete rows or change the schema.',
  },
  {
    label: 'budgets',
    body: '120 calls a minute per person · 60 per account · 10 writes. Refused before the account is looked up, so a flood costs no decryption.',
  },
  {
    label: 'releases',
    body: 'Images are signed, with an SBOM and build provenance, by a workflow anyone can read. No telemetry, no update check.',
  },
];

function Security() {
  return (
    <section id="security" className="scroll-mt-16 border-t border-hairline">
      <div className="mx-auto max-w-6xl px-6 py-20 sm:py-24">
        <h2 className="max-w-2xl text-3xl sm:text-4xl">
          More accounts should not mean more trust.
        </h2>

        <dl className="mt-12 border-t border-hairline">
          {guarantees.map((g) => (
            <div
              key={g.label}
              className="grid gap-1 border-b border-hairline py-4 sm:grid-cols-[10rem_1fr] sm:gap-6"
            >
              <dt className="font-mono text-xs text-paper">{g.label}</dt>
              <dd className="m-0 text-sm leading-relaxed text-bench">{g.body}</dd>
            </div>
          ))}
        </dl>

        <p className="mt-8 max-w-2xl text-sm leading-relaxed text-bench">
          It has limits, and they are written down:{' '}
          <a href={links.limits} className="text-paper underline underline-offset-4">
            what Roster does not protect against
          </a>
          . Found a problem?{' '}
          <a href={links.security} className="text-paper underline underline-offset-4">
            Report it privately
          </a>
          .
        </p>
      </div>
    </section>
  );
}

/* -------------------------------------------------------------- connectors */

/** Keep each list in step with its package under packages/connectors. */
const connectors = [
  {
    name: 'Linear',
    status: 'Ready',
    body: 'Read issues, teams and projects; create issues and comments. Nothing to set up: connect and go.',
    tools: [
      'linear_list_issues',
      'linear_get_issue',
      'linear_list_teams',
      'linear_list_projects',
      'linear_create_issue',
      'linear_create_comment',
    ],
  },
  {
    name: 'Slack',
    status: 'Ready',
    body: 'Search, read channels and threads, look up people, draft and send. Slack requires an app of your own, created in your workspace, so one install serves one workspace.',
    tools: [
      'slack_search_public',
      'slack_search_public_and_private',
      'slack_search_channels',
      'slack_search_users',
      'slack_read_channel',
      'slack_read_thread',
      'slack_read_user_profile',
      'slack_list_channel_members',
      'slack_send_message_draft',
      'slack_send_message',
    ],
  },
  {
    name: 'Gmail',
    status: 'Experimental',
    body: 'Read and draft only: it cannot send, delete or change a message. It runs on Google’s own Gmail MCP server, which Google offers as a developer preview, and needs an OAuth client of your own.',
    tools: [
      'gmail_search_threads',
      'gmail_get_thread',
      'gmail_get_message',
      'gmail_list_labels',
      'gmail_list_drafts',
      'gmail_create_draft',
    ],
  },
];

/** Named as intentions, not as products. Nothing below is written. */
const planned = ['Notion', 'Atlassian'];

function Connectors() {
  return (
    <section id="connectors" className="scroll-mt-16 border-t border-hairline">
      <div className="mx-auto max-w-6xl px-6 py-20 sm:py-24">
        <h2 className="text-3xl sm:text-4xl">Connectors</h2>
        <p className="mt-4 max-w-2xl text-bench">
          Roster talks to each app’s own MCP server and offers a chosen set of its tools. A
          connector is a short description of that server and of which tools write.{' '}
          <a href={links.connectors} className="text-paper underline underline-offset-4">
            Setup and limits for each
          </a>
          .
        </p>

        <div className="mt-12 grid gap-6 lg:grid-cols-3">
          {connectors.map((c) => (
            <div key={c.name} className="rounded-xl border border-hairline bg-surface p-6 sm:p-7">
              <div className="flex items-baseline justify-between gap-4">
                <h3 className="text-xl">{c.name}</h3>
                <span className="font-mono text-[11px] tracking-wide text-paper uppercase">
                  {c.status}
                </span>
              </div>
              <p className="mt-3 text-sm leading-relaxed text-bench">{c.body}</p>
              <ul className="mt-5 flex flex-wrap gap-2">
                {c.tools.map((t) => (
                  <li
                    key={t}
                    className="rounded-md border border-hairline px-2.5 py-1 font-mono text-[11px] text-bench"
                  >
                    {t}
                  </li>
                ))}
              </ul>
            </div>
          ))}

          <div className="rounded-xl border border-dashed border-hairline p-6 sm:p-7 lg:col-span-3">
            <div className="flex items-baseline justify-between gap-4">
              <h3 className="text-xl text-bench">Planned</h3>
              <span className="font-mono text-[11px] tracking-wide text-bench uppercase">
                Not built
              </span>
            </div>
            <p className="mt-3 max-w-2xl text-sm leading-relaxed text-bench">
              Intended and undated. None of these exist today. If you need one,{' '}
              <a href={links.discussions} className="text-paper underline underline-offset-4">
                say so
              </a>{' '}
              or{' '}
              <a href={links.contributing} className="text-paper underline underline-offset-4">
                write it
              </a>
              .
            </p>
            <ul className="mt-5 flex flex-wrap gap-2">
              {planned.map((t) => (
                <li
                  key={t}
                  className="rounded-md border border-dashed border-hairline px-2.5 py-1 font-mono text-[11px] text-bench"
                >
                  {t}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------- quick start */

/**
 * The same commands as the README. Shown here so a visitor can judge how much
 * work "self-hosted" means before they click through, not as a second copy of
 * the instructions: the guide it links to is the one that is kept complete.
 */
const quickStart = [
  {
    comment: '# 1. Get the Compose file',
    lines: [
      'mkdir roster && cd roster',
      `curl -fsSLO ${links.repo}/releases/latest/download/compose.yaml`,
    ],
  },
  { comment: '# 2. Generate the secrets into .env (five lines, in the guide)', lines: [] },
  {
    comment: '# 3. Create your API token. It is shown once',
    lines: ['docker run --rm ghcr.io/myroster-ai/roster token alice'],
  },
  { comment: '# 4. Start it', lines: ['docker compose up -d'] },
  {
    comment: '# 5. Add it to your assistant. This is Claude Code',
    lines: [
      'claude mcp add --transport http roster http://127.0.0.1:8080/mcp \\',
      '  --header "Authorization: Bearer rst_your_token_here"',
    ],
  },
];

function QuickStart() {
  return (
    <section id="start" className="scroll-mt-16 border-t border-hairline">
      <div className="mx-auto max-w-6xl px-6 py-20 sm:py-24">
        <div className="grid gap-12 lg:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)] lg:gap-16">
          <div>
            <h2 className="text-3xl sm:text-4xl">Start it with Docker Compose</h2>
            <p className="mt-4 leading-relaxed text-bench">
              You need Docker with Compose. Roster and its own Postgres run on your machine and are
              reachable only from it. Put it behind HTTPS when you want to use it from another
              machine, or share it with a few people.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <a
                href={links.gettingStarted}
                className="rounded-lg bg-paper px-5 py-3 text-sm font-medium text-ink transition-opacity hover:opacity-90"
              >
                Read the guide
              </a>
              <a
                href={links.deployment}
                className="text-sm text-bench underline underline-offset-4 transition-colors hover:text-paper"
              >
                Deploying on a server
              </a>
            </div>
          </div>

          <div className="overflow-hidden rounded-xl border border-hairline bg-surface">
            <div className="flex items-center gap-2 border-b border-hairline px-4 py-2.5 font-mono text-[11px] tracking-wide text-bench">
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-bench" />
              terminal
            </div>
            <pre className="overflow-x-auto p-4 font-mono text-[13px] leading-relaxed sm:p-5">
              <code>
                {quickStart.map((block, i) => (
                  <span key={block.comment} className="block">
                    {i > 0 && '\n'}
                    <span className="text-bench">{block.comment}</span>
                    {'\n'}
                    {block.lines.map((line) => (
                      <span key={line} className="text-paper">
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
      </div>
    </section>
  );
}

/* ------------------------------------------------------------- open source */

const openSource = [
  {
    title: 'Apache-2.0',
    body: 'Use it, change it, run it at work, build on it. Keep the licence and the notices with any copy you pass on.',
    href: links.license,
    cta: 'Read the licence',
  },
  {
    title: 'Built in the open',
    body: 'Code, issues and releases are public. Questions and ideas go to GitHub Discussions.',
    href: links.discussions,
    cta: 'Join the discussion',
  },
  {
    title: 'Yours to extend',
    body: 'A connector describes an app’s MCP server and which of its tools write. New ones are welcome, checked against the live service.',
    href: links.contributing,
    cta: 'How to contribute',
  },
];

function OpenSource() {
  return (
    <section id="open-source" className="scroll-mt-16 border-t border-hairline">
      <div className="mx-auto max-w-6xl px-6 py-20 sm:py-24">
        <p className="font-mono text-xs tracking-[0.12em] text-bench uppercase">Where this is</p>
        <h2 className="mt-5 max-w-2xl text-3xl sm:text-4xl">Open source, and early.</h2>
        <p className="mt-6 max-w-2xl leading-relaxed text-bench">
          Roster is pre-1.0: three connectors, sign-in by API token, one copy of the gateway. It
          does what this page says and not more yet; the roadmap is in the README. There is no paid
          tier and nothing to buy.
        </p>

        <div className="mt-12 grid gap-6 sm:grid-cols-3">
          {openSource.map((item) => (
            <div key={item.title} className="rounded-xl border border-hairline bg-surface p-6">
              <h3 className="text-lg">{item.title}</h3>
              <p className="mt-2.5 text-sm leading-relaxed text-bench">{item.body}</p>
              <a
                href={item.href}
                className="mt-4 inline-block text-sm text-paper underline underline-offset-4"
              >
                {item.cta}
              </a>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

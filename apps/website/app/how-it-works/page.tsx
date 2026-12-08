import type { Metadata } from 'next';
import { SiteFooter, SiteHeader, SkipLink } from '@/components/site-chrome';
import { links, shareImage, site } from '@/site.config';

/*
 * Roster explained for someone who has not read an RFC and does not intend to.
 *
 * The technical account is docs/how-it-works.md in the repository, and that one
 * is the reference. This page says the same things in plainer words, so every
 * claim here has to be a claim that document also makes. When the two disagree,
 * this page is the one that is wrong.
 */

const title = 'How Roster works';
const description =
  'Roster in plain language: what it is, what happens when your AI assistant uses one of your accounts, where your sign-ins are kept, and what it does not protect you from.';

export const metadata: Metadata = {
  title,
  description,
  alternates: { canonical: '/how-it-works' },
  // A page's openGraph replaces the layout's rather than merging with it, so
  // the fields that do not change are repeated here.
  openGraph: {
    type: 'article',
    url: '/how-it-works',
    siteName: site.name,
    title,
    description,
    images: [shareImage],
  },
  twitter: { card: 'summary_large_image', title, description, images: [shareImage.url] },
};

export default function HowItWorks() {
  return (
    <>
      <SkipLink />
      <SiteHeader />

      <main id="main">
        <article className="mx-auto max-w-3xl px-6 pt-16 pb-20 sm:pt-24 sm:pb-28">
          <p className="font-mono text-xs tracking-[0.12em] text-ink/65 uppercase">
            In plain language
          </p>
          <h1 className="mt-5 text-[2.4rem] leading-[1.05] sm:text-5xl">How Roster works</h1>
          <p className="mt-6 text-lg leading-relaxed text-ink/65">
            What it is, what happens when your assistant uses one of your accounts, where your
            sign-ins are kept, and where the protection ends. No background needed.
          </p>

          <Section title="The problem">
            <P>
              AI assistants reach apps like Linear, Cloudflare and Gmail through connections called
              MCP servers. Each connection is signed in to one account.
            </P>
            <P>
              Most people have more than one: a work account and a personal one, or one for each
              client. With one connection per account you end up signing out and back in, or setting
              the same app up several times and keeping track of which copy is which. And when the
              assistant is about to send or create something, nothing tells you which account it is
              about to do it in.
            </P>
          </Section>

          <Section title="What Roster is">
            <P>
              Roster is a program you run yourself. It sits between your assistant and the apps. You
              connect each account to Roster once and give it a name, such as <Name>work</Name> or{' '}
              <Name>personal</Name>. From then on the assistant talks only to Roster, and says which
              account it means by that name.
            </P>
            <P>
              Think of a key cabinet. Every key has a label. The assistant can ask for a door to be
              opened with the key labelled <Name>work</Name>, but it is never handed a key.
            </P>
          </Section>

          <Section title="What happens when you ask for something">
            <ol className="mt-6 space-y-5">
              <Step n={1} title="You ask.">
                “List my open issues in work.”
              </Step>
              <Step n={2} title="The assistant asks Roster.">
                It asks for the issues of the account named <Name>work</Name>. It has no sign-in of
                its own for Linear, only the name.
              </Step>
              <Step n={3} title="Roster checks who is asking.">
                Every request carries your personal Roster token. Roster looks for the account named{' '}
                <Name>work</Name> among your accounts only, and unlocks its stored sign-in.
              </Step>
              <Step n={4} title="If it would change something, Roster asks you first.">
                Creating, sending and disconnecting stop at a prompt that names the account. Nothing
                is sent to the app unless you approve. Closing the prompt, or ignoring it, counts as
                no. With a passkey, you approve on Roster’s own page instead, with Touch ID or Face
                ID.
              </Step>
              <Step n={5} title="Roster passes the request on.">
                It goes to the app’s own official server, and the answer comes back to the
                assistant.
              </Step>
            </ol>

            <P>
              Roster keeps your connected accounts and their encrypted sign-ins. It does not keep
              your issues, messages or mail: those pass through on their way to the assistant and
              are not stored.
            </P>
          </Section>

          <Section title="Where your sign-ins are kept">
            <P>
              On your own machine or server, in a database, encrypted. Each one is locked with its
              own key, and all of those keys are locked with a master key that is kept outside the
              database. A copy of the database alone, such as a lost backup, contains nothing anyone
              can use.
            </P>
            <P>
              Roster never sees your password for an app. You sign in on the app’s own page, and the
              app gives Roster a permission it can use on your behalf. You can withdraw that
              permission in the app’s settings whenever you like.
            </P>
            <P>
              The assistant never sees a sign-in either. There is no request it can make that
              returns one.
            </P>
          </Section>

          <Section title="What “self-hosted” means">
            <P>
              There is no Roster service to sign up for. You download Roster and run it, on your
              laptop or on a server you control. It needs Docker and a few commands in a terminal;
              the <A href={links.gettingStarted}>getting-started guide</A> has them.
            </P>
            <P>
              Because you run it, nobody else holds your accounts, including the people who write
              Roster. It reports nothing back: no usage statistics and no check for updates.
            </P>
          </Section>

          <Section title="What it does not protect you from">
            <P>Worth knowing before you connect anything:</P>
            <ul className="mt-5 space-y-3.5">
              <Limit>
                <strong className="font-medium text-ink">An approval you did not read.</strong>{' '}
                Roster makes sure the prompt is shown and names the account. It cannot make anyone
                read it.
              </Limit>
              <Limit>
                <strong className="font-medium text-ink">A lost Roster token.</strong> It works
                until you remove it. Whoever holds it can read through your connected accounts, and
                approve your changes too, unless you approve with a passkey.
              </Limit>
              <Limit>
                <strong className="font-medium text-ink">Misleading content.</strong> The assistant
                reads what the app returns, and a message or document can be written to mislead an
                assistant. Asking before writes and limiting how fast accounts can be read narrow
                what that can achieve. They do not remove the risk.
              </Limit>
              <Limit>
                <strong className="font-medium text-ink">
                  Someone with access to the machine.
                </strong>{' '}
                Whoever controls the computer Roster runs on controls Roster.
              </Limit>
            </ul>
            <P>
              The complete list is in the <A href={links.limits}>technical description</A>.
            </P>
          </Section>

          <Section title="Questions">
            <dl className="mt-6 divide-y divide-hairline border-y border-hairline">
              <Question q="Is there a hosted version?">
                No. Roster is self-hosted only, and there is no plan for us to hold anyone’s
                accounts.
              </Question>
              <Question q="What does it cost?">
                Nothing. Roster is open source under the Apache 2.0 licence. You pay only for
                whatever you choose to run it on.
              </Question>
              <Question q="Do I need to be a developer?">
                You need to be comfortable running a few commands in a terminal, and to have Docker
                installed. Setting it up is done once. Using it afterwards is ordinary conversation
                with your assistant.
              </Question>
              <Question q="Which assistants work with it?">
                Any that can connect to a remote MCP server and send a token with each request, and
                the Claude desktop and web apps through Roster’s own sign-in. There are instructions
                for Claude Code, the Claude apps, Cursor and VS Code in{' '}
                <A href={links.clients}>the client guide</A>. To approve writes, the assistant’s app
                also has to be able to show Roster’s prompt. One that cannot is still able to read;
                every write is refused.
              </Question>
              <Question q="Can my assistant approve its own changes?">
                Not if you add a passkey. Without one, an assistant that can read your Roster token,
                which sits in its app’s settings, could approve its own changes. With one, every
                change is approved on Roster’s own page with Touch ID, Face ID or a security key,
                and only the person who runs Roster can add or remove a passkey. Accounts you trust
                still let your agents work without asking. <A href={links.passkeys}>How it works</A>
                .
              </Question>
              <Question q="Which apps can I connect?">
                Linear, Cloudflare, Craft, Notion, ClickUp, Stacklist and Gmail today. Only Gmail
                needs setup: an OAuth client you create in Google Cloud, which takes a few minutes.
                Atlassian is planned and not built.{' '}
                <A href={links.connectors}>What each one can do</A>.
              </Question>
              <Question q="Can several people share one install?">
                Yes. Each person gets their own token, and their accounts are kept apart by the
                database itself, not only by Roster’s code.
              </Question>
              <Question q="What if I lose the master key?">
                The stored sign-ins cannot be read any more, by anyone. Nothing in the apps is
                harmed: you connect the accounts again. Keep a copy of the key somewhere safe.
              </Question>
              <Question q="How do I know the software is what it claims to be?">
                The code is public, and every released image is signed by the public build that
                produced it. <A href={links.security}>The security policy</A> shows how to check a
                signature and how to report a problem.
              </Question>
            </dl>
          </Section>

          <div className="mt-16 flex flex-wrap items-center gap-3">
            <a
              href={links.gettingStarted}
              className="rounded-lg bg-ink px-5 py-3 text-sm font-medium text-paper transition-opacity hover:opacity-90"
            >
              Get started
            </a>
            <a
              href={links.design}
              className="rounded-lg border border-hairline px-5 py-3 text-sm font-medium text-ink transition-colors hover:border-ink"
            >
              Read the technical version
            </a>
          </div>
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

/** An account name, set the way the demo on the home page sets it. */
function Name({ children }: { children: React.ReactNode }) {
  return <span className="font-mono text-[0.9em] text-ink">{children}</span>;
}

function A({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} className="text-ink underline underline-offset-4">
      {children}
    </a>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <li className="grid grid-cols-[2rem_1fr] gap-x-3">
      <span aria-hidden="true" className="pt-0.5 font-mono text-sm text-ink/65">
        {n}
      </span>
      <div>
        <p className="font-medium text-ink">{title}</p>
        <p className="mt-1.5 leading-relaxed text-ink/65">{children}</p>
      </div>
    </li>
  );
}

function Limit({ children }: { children: React.ReactNode }) {
  return (
    <li className="grid grid-cols-[1rem_1fr] gap-x-2 leading-relaxed text-ink/65">
      <span aria-hidden="true">·</span>
      <span>{children}</span>
    </li>
  );
}

function Question({ q, children }: { q: string; children: React.ReactNode }) {
  return (
    <div className="py-5">
      <dt className="font-medium text-ink">{q}</dt>
      <dd className="m-0 mt-2 leading-relaxed text-ink/65">{children}</dd>
    </div>
  );
}

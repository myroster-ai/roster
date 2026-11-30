'use client';

import { useEffect, useState } from 'react';
import { RosterMark } from '@/components/mark';

/**
 * "How it works" as a story in three steps: too many accounts, one Roster,
 * just ask. The steps take turns on their own until someone picks one, and
 * stay still for anyone who has asked for less motion. Every panel is in the
 * page (only hidden), so the text is there without script.
 *
 * Nothing here is invented: the apps are the connectors that exist, the
 * clients are ones docs/clients.md covers, and `account` really is the
 * argument Roster adds to every tool.
 */

const ADVANCE_MS = 6000;

const steps = [
  {
    tab: 'Too many accounts',
    Picture: Scattered,
    title: 'Too many accounts.',
    body: 'A work Linear and a freelance one, two Gmails, a client’s Cloudflare. An assistant connects to one of each, and switching means signing out and in again.',
  },
  {
    tab: 'Connect them once',
    Picture: Sheet,
    title: 'Connect them once.',
    body: 'Run Roster on Railway in one click, or with Docker. Sign in to each account on the app’s own page, once, and give it a name. The tokens stay encrypted on your server.',
  },
  {
    tab: 'Just ask',
    Picture: Ask,
    title: 'Just ask.',
    body: 'Claude, ChatGPT or Cursor needs one connection: Roster. Say which account you mean, and Roster makes the call with that one.',
  },
] as const;

const accounts = [
  { app: 'Linear', alias: 'work' },
  { app: 'Linear', alias: 'freelance' },
  { app: 'Gmail', alias: 'personal' },
  { app: 'Gmail', alias: 'work' },
  { app: 'Cloudflare', alias: 'work' },
  { app: 'Cloudflare', alias: 'freelance' },
] as const;

/** Step 1: loose logins, tilted, most of them signed out. */
function Scattered() {
  const tilt = ['-rotate-3', 'rotate-2', 'rotate-1', '-rotate-2', 'rotate-3', '-rotate-1'];
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
      {accounts.map((a, i) => (
        <div
          key={a.app + a.alias}
          className={`rounded-xl border border-dashed border-ink/40 bg-paper px-4 py-3 ${tilt[i]}`}
        >
          <p className="text-sm font-medium">{a.app}</p>
          <p className="mt-1 font-mono text-[11px] text-ink/60">
            {i % 3 === 0 ? 'signed in' : 'signed out'}
          </p>
        </div>
      ))}
    </div>
  );
}

/** Step 2: the same accounts, each with a name, on one sheet. */
function Sheet() {
  return (
    <div className="overflow-hidden rounded-2xl border border-ink bg-paper">
      <div className="flex items-center justify-between px-5 pt-4 pb-2">
        <span className="font-mono text-[11px] tracking-[0.14em] text-ink/65 uppercase">
          Your roster
        </span>
        <RosterMark className="h-4 w-auto text-ink" />
      </div>
      <ol className="m-0 list-none p-0 pb-2">
        {accounts.map((a, i) => (
          <li
            key={a.app + a.alias}
            className="grid grid-cols-[1.75rem_5.5rem_1fr_auto] items-center gap-x-2 border-t border-hairline px-5 py-2.5"
          >
            <span className="font-mono text-[11px]">{String(i + 1).padStart(2, '0')}</span>
            <span className="text-sm font-medium">{a.app}</span>
            <span className="font-display text-[16px] font-extrabold tracking-[-0.02em]">
              {a.alias}
            </span>
            <span className="font-mono text-[10px] tracking-[0.12em] text-ink/60 uppercase">
              Connected
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Step 3: the assistant asks Roster, Roster picks the named account. */
function Ask() {
  return (
    <div className="grid gap-4">
      <div className="rounded-2xl bg-ink px-5 py-4 text-paper">
        <p className="text-[15px] leading-snug">
          <span aria-hidden="true" className="mr-2 text-bench">
            ▸
          </span>
          What is still open in my freelance Linear?
        </p>
        <p className="mt-2 truncate font-mono text-[12px] text-bench">
          linear_list_issues <span className="text-paper/60">account:</span>{' '}
          <span className="text-paper">&quot;freelance&quot;</span>
        </p>
      </div>

      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3">
        <ul className="m-0 grid list-none gap-2 p-0">
          {['Claude', 'ChatGPT', 'Cursor'].map((c) => (
            <li
              key={c}
              className="rounded-full border border-ink px-3 py-1.5 text-center text-sm font-medium"
            >
              {c}
            </li>
          ))}
        </ul>
        <div className="flex flex-col items-center gap-2">
          <span aria-hidden="true" className="font-mono text-ink/50">
            →
          </span>
          <span className="rounded-xl bg-ink p-3 text-paper">
            <RosterMark className="h-6 w-auto" />
          </span>
          <span aria-hidden="true" className="font-mono text-ink/50">
            →
          </span>
        </div>
        <ul className="m-0 grid list-none gap-2 p-0">
          {accounts.slice(0, 3).map((a) => {
            const live = a.app === 'Linear' && a.alias === 'freelance';
            return (
              <li
                key={a.app + a.alias}
                className={`rounded-full border px-3 py-1.5 text-center text-sm ${
                  live
                    ? 'border-active bg-active font-semibold text-paper'
                    : 'border-hairline text-ink/55'
                }`}
              >
                {a.app} · {a.alias}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}

export function HowSteps() {
  const [active, setActive] = useState(0);
  const [auto, setAuto] = useState(true);

  useEffect(() => {
    if (!auto) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const id = window.setInterval(() => setActive((i) => (i + 1) % steps.length), ADVANCE_MS);
    return () => window.clearInterval(id);
  }, [auto]);

  return (
    <div className="mt-14">
      <div
        role="tablist"
        aria-label="How Roster works"
        className="grid gap-2 rounded-2xl border border-ink p-1.5 sm:grid-cols-3"
      >
        {steps.map((s, i) => (
          <button
            key={s.tab}
            type="button"
            role="tab"
            id={`how-tab-${i}`}
            aria-selected={active === i}
            aria-controls={`how-panel-${i}`}
            onClick={() => {
              setActive(i);
              setAuto(false);
            }}
            className={`flex items-center gap-3 rounded-xl px-4 py-3 text-left text-sm font-medium transition-colors ${
              active === i ? 'bg-ink text-paper' : 'text-ink/70 hover:bg-surface'
            }`}
          >
            <span
              className={`grid h-6 w-6 shrink-0 place-items-center rounded-full font-mono text-[11px] ${
                active === i ? 'bg-paper text-ink' : 'border border-ink/30'
              }`}
            >
              {i + 1}
            </span>
            {s.tab}
          </button>
        ))}
      </div>

      {steps.map((s, i) => {
        const Picture = s.Picture;
        return (
          <div
            key={s.tab}
            role="tabpanel"
            id={`how-panel-${i}`}
            aria-labelledby={`how-tab-${i}`}
            hidden={active !== i}
            className="mt-8 grid items-center gap-10 rounded-2xl border border-hairline bg-surface p-6 sm:p-10 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]"
          >
            <div>
              <p className="font-display text-6xl font-extrabold tracking-[-0.04em] text-ink/15">
                {String(i + 1).padStart(2, '0')}
              </p>
              <h3 className="mt-3 text-3xl">{s.title}</h3>
              <p className="mt-3 max-w-md text-lg leading-relaxed text-ink/75">{s.body}</p>
            </div>
            <Picture />
          </div>
        );
      })}
    </div>
  );
}

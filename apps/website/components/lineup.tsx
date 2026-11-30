import type { CSSProperties } from 'react';
import { RosterMark } from '@/components/mark';

/**
 * The hero: a team sheet of connected accounts. Three requests take turns, and
 * for each one the account it needs is put in play while the rest wait on the
 * bench. That is the product in one picture: many accounts of the same apps,
 * one in play per call, chosen by name.
 *
 * Nothing here is invented. The tools are ones the connectors expose, and
 * `account` really is the argument Roster adds to every tool. The motion is
 * pure CSS (see the end of globals.css): no script, every row readable at all
 * times, and still for anyone who has asked for less motion.
 */

const SCENE_SECONDS = 4;
const SCENES = 3;

const accounts = [
  { app: 'Linear', alias: 'work', who: 'company workspace', scene: 0 },
  { app: 'Linear', alias: 'personal', who: 'side project' },
  { app: 'Gmail', alias: 'personal', who: 'you@gmail.com', scene: 1 },
  { app: 'Cloudflare', alias: 'freelance', who: 'client account', scene: 2 },
  { app: 'Gmail', alias: 'work', who: 'you@company.com' },
] as const;

const requests = [
  { ask: 'What is on my plate at work this week?', call: 'linear_list_issues', alias: 'work' },
  {
    ask: 'Did my landlord reply? Draft a thank-you.',
    call: 'gmail_search_threads',
    alias: 'personal',
  },
  {
    ask: 'Is my client’s site pointing at the new server yet?',
    call: 'cloudflare_get',
    alias: 'freelance',
  },
];

/** A negative delay starts scene k's animation k scenes into the loop. */
function delayFor(scene: number): CSSProperties {
  const offset = ((SCENES - scene) % SCENES) * SCENE_SECONDS;
  return { '--delay': `-${offset}s` } as CSSProperties;
}

export function Lineup() {
  return (
    <figure className="m-0">
      <div className="overflow-hidden rounded-2xl border border-ink bg-paper shadow-[8px_8px_0_0_var(--color-ink)]">
        {/* The request, as typed to the assistant, and the call it becomes. */}
        <div className="border-b border-ink bg-ink px-5 py-4 text-paper sm:px-6">
          <div className="grid">
            {requests.map((r, i) => (
              <div
                key={r.alias + r.call}
                className="lineup-scene"
                style={delayFor(i)}
                data-first={i === 0 ? '' : undefined}
                aria-hidden={i === 0 ? undefined : true}
              >
                <p className="text-[15px] leading-snug sm:text-base">
                  <span aria-hidden="true" className="mr-2 text-bench">
                    ▸
                  </span>
                  {r.ask}
                </p>
                <p className="mt-2 truncate font-mono text-[12px] text-bench">
                  {r.call} <span className="text-paper/60">account:</span>{' '}
                  <span className="text-paper">&quot;{r.alias}&quot;</span>
                </p>
              </div>
            ))}
          </div>
        </div>

        {/* The sheet itself. */}
        <div className="flex items-center justify-between px-5 pt-4 pb-2 sm:px-6">
          <span className="font-mono text-[11px] tracking-[0.14em] text-ink/65 uppercase">
            Your roster
          </span>
          <RosterMark className="h-4 w-auto text-ink" />
        </div>

        <ol className="m-0 list-none p-0 pb-2">
          {accounts.map((a, i) => (
            <li
              key={a.app + a.alias}
              className="lineup-row grid grid-cols-[1.75rem_4.25rem_1fr_auto] items-center gap-x-2 border-t border-hairline px-5 py-3 sm:grid-cols-[2rem_5rem_1fr_auto] sm:px-6"
              data-scene={'scene' in a ? '' : undefined}
              data-first={'scene' in a && a.scene === 0 ? '' : undefined}
              style={'scene' in a ? delayFor(a.scene) : undefined}
            >
              <span className="font-mono text-[11px]">{String(i + 1).padStart(2, '0')}</span>
              <span className="text-sm font-medium">{a.app}</span>
              <span className="min-w-0">
                <span className="font-display text-[17px] font-extrabold tracking-[-0.02em]">
                  {a.alias}
                </span>
                <span className="ml-2 hidden font-mono text-[11px] sm:inline">{a.who}</span>
              </span>
              <span
                aria-hidden="true"
                className="lineup-status grid rounded-full border px-2.5 py-0.5 text-center font-mono text-[10px] tracking-[0.12em] uppercase"
              >
                <span className="in-play">In play</span>
                <span className="bench">Bench</span>
              </span>
            </li>
          ))}
        </ol>
      </div>

      <figcaption className="mt-5 text-sm text-ink/65">
        Two Linears, two Gmails, one Cloudflare. Each request names an account, and Roster uses that
        one.
      </figcaption>
    </figure>
  );
}

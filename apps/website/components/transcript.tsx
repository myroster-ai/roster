/**
 * The hero demo: two accounts of one app, read in the same breath, then a write
 * that stops and asks.
 *
 * Nothing here is invented. The `linear_*` tools are the curated set the Linear
 * connector actually exposes, `account` really is the injected alias argument,
 * and the confirmation reproduces what `summariseWrite()` builds in
 * apps/gateway-server/src/write-gate.ts — the "WRITE on <account>" lead, then
 * Tool / Account / Arguments. The trailing "Approve?" is drawn as the two
 * buttons a client would render for it. If that prompt is ever reworded, reword
 * it here too.
 *
 * It is static markup, not an animation: the point is that you can read the
 * account name on every line, and a thing that types itself out is a thing you
 * have to wait for before you can.
 */

/** Read calls. Both accounts are Linear; the alias is the only difference. */
const reads = [
  { tool: 'linear_list_issues', account: 'personal', result: '12 issues' },
  { tool: 'linear_list_issues', account: 'work', result: '4 issues' },
];

export function Transcript() {
  return (
    <figure className="m-0">
      <div className="overflow-hidden rounded-xl border border-hairline bg-surface">
        <div className="flex items-center gap-2 border-b border-hairline px-4 py-2.5 font-mono text-[11px] tracking-wide text-bench">
          <span className="inline-block h-1.5 w-1.5 rounded-full bg-bench" />
          mcp server: roster
        </div>

        <div className="space-y-5 overflow-x-auto p-4 font-mono text-[13px] leading-relaxed sm:p-5">
          <Prompt>List my open Linear issues from both accounts.</Prompt>

          <div className="space-y-1.5">
            {reads.map((call) => (
              <div key={call.account} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="text-paper">{call.tool}</span>
                <span className="text-bench">
                  account: <span className="text-paper">&quot;{call.account}&quot;</span>
                </span>
                <span className="text-bench">→ {call.result}</span>
              </div>
            ))}
          </div>

          <Prompt>File the flaky-CI one on work.</Prompt>

          <div className="space-y-3">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="text-paper">linear_create_issue</span>
              <span className="text-bench">
                account: <span className="text-paper">&quot;work&quot;</span>
              </span>
            </div>

            {/*
             * The one place on the page that spends the accent, and the reason
             * the accent exists: this is the account about to be written to.
             */}
            <div className="rounded-lg border border-hairline bg-ink p-4">
              <p className="text-paper">
                Roster is about to perform a <span className="text-paper">WRITE</span> on{' '}
                <span className="font-medium text-active">work</span>{' '}
                <span className="text-bench">(you@example.com)</span>.
              </p>

              <dl className="mt-3 space-y-0.5 text-bench">
                <Field label="Tool" value="linear_create_issue" />
                <Field label="Account" value="work (you@example.com)" />
              </dl>
              <p className="mt-2 text-bench">Arguments:</p>
              <dl className="space-y-0.5 pl-4 text-bench">
                <Field label="title" value="Checkout suite is flaky on CI" />
                <Field label="team" value="ENG" />
              </dl>

              <div className="mt-4 flex items-center gap-2 text-xs">
                {/* Spans, not buttons — this is a picture of a client prompt,
                    and a focusable control that does nothing is a trap. */}
                <span className="rounded-md border border-hairline px-3 py-1.5 text-bench">
                  Decline
                </span>
                <span className="rounded-md bg-paper px-3 py-1.5 font-medium text-ink">
                  Approve
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <figcaption className="mt-3 text-sm text-bench">
        Roster asks the human, through your MCP client, and names the account before it writes. A
        client that cannot show a prompt gets a refusal, never a silent write.
      </figcaption>
    </figure>
  );
}

function Prompt({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex gap-2.5 text-paper">
      <span aria-hidden="true" className="text-bench">
        ▸
      </span>
      <span>{children}</span>
    </p>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-2">
      <dt>{label}:</dt>
      <dd className="m-0 text-paper">{value}</dd>
    </div>
  );
}

/**
 * The approval prompt a person sees before Roster writes anything.
 *
 * It reproduces what `summariseWrite()` builds in
 * apps/gateway-server/src/write-gate.ts: the "WRITE on <account>" lead, then
 * the tool and the arguments on a line each. The buttons are drawn as a client
 * renders them. If that prompt is ever reworded, reword it here too.
 */
export function ApprovalPrompt() {
  return (
    <figure className="m-0">
      <div className="rounded-2xl border border-ink bg-paper p-5 shadow-[8px_8px_0_0_var(--color-ink)] sm:p-6">
        <p className="font-mono text-[11px] tracking-[0.14em] text-ink/65 uppercase">
          Roster requests your input
        </p>

        <p className="mt-4 text-[15px] leading-relaxed">
          Roster is about to perform a <span className="font-semibold">WRITE</span> on{' '}
          {/* The account about to be written to is the account in play. */}
          <span className="rounded bg-active px-1.5 py-0.5 font-mono text-[13px] font-medium text-paper">
            work
          </span>{' '}
          <span className="text-ink/65">(you@company.com)</span>.
        </p>

        <dl className="mt-4 space-y-1 border-t border-hairline pt-4 font-mono text-[12.5px]">
          <Field label="Tool" value="linear_create_issue" />
          <Field label="Arguments" value="team: ENG · title: Checkout suite is flaky on CI" />
        </dl>

        <div className="mt-5 flex items-center justify-end gap-2 text-sm">
          {/* Spans, not buttons: this is a picture of a client's prompt, and a
              focusable control that does nothing is a trap. */}
          <span className="rounded-lg border border-hairline px-4 py-2 text-ink/65">Decline</span>
          <span className="rounded-lg bg-ink px-4 py-2 font-medium text-paper">Submit</span>
        </div>
      </div>
    </figure>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid grid-cols-[5.5rem_1fr] gap-2">
      <dt className="text-ink/65">{label}</dt>
      <dd className="m-0">{value}</dd>
    </div>
  );
}

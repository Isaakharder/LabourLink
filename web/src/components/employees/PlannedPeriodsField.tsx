import { useEffect, useRef } from "react";
import {
  draftOverlaps,
  MAX_PLANNED_PERIODS,
  newDraftKey,
  PLANNED_PERIODS_NOTE,
  PlannedPeriodDraft,
  rangesOverlap,
} from "../../lib/plannedPeriods";

interface PlannedPeriodsFieldProps {
  drafts: PlannedPeriodDraft[];
  onChange: (drafts: PlannedPeriodDraft[]) => void;
  readOnly?: boolean;
  // Field errors keyed "plannedPeriods.<i>.startDate|endDate" or "plannedPeriods".
  errors: Record<string, string>;
  // The confirmed employment the form currently shows (start, end or null =
  // ongoing), to say when a plan overlaps it — allowed, e.g. a renewal.
  confirmed: { start: string; end: string | null } | null;
  // The plan to scroll to and highlight when opened from a planned bar.
  focusId?: string | null;
}

// "Next employment / permit periods": the planned periods editor shared by
// the Employees Directory form and the Employment Timeline editor. Only the
// list changes here; the parent form saves it with the employee (planning
// only — the confirmed dates above are never changed by it).
export function PlannedPeriodsField({ drafts, onChange, readOnly = false, errors, confirmed, focusId }: PlannedPeriodsFieldProps) {
  const overlaps = draftOverlaps(drafts);
  const focusRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = focusRef.current;
    if (!el) return;
    el.scrollIntoView?.({ block: "nearest" });
    if (!readOnly) el.querySelector<HTMLInputElement>("input")?.focus();
    // Only when the editor opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function update(key: string, patch: Partial<PlannedPeriodDraft>) {
    onChange(drafts.map((d) => (d.key === key ? { ...d, ...patch } : d)));
  }

  return (
    <fieldset className="planned-periods" aria-describedby="planned-periods-note">
      <legend>Next employment / permit periods</legend>
      <p id="planned-periods-note" className="planned-periods-note">
        {PLANNED_PERIODS_NOTE}
      </p>

      {drafts.length === 0 && <p className="planned-periods-empty">No planned periods.</p>}

      {drafts.map((d, i) => {
        const n = i + 1;
        const startErr = errors[`plannedPeriods.${i}.startDate`];
        const endErr = errors[`plannedPeriods.${i}.endDate`];
        const rowErr = errors[`plannedPeriods.${i}`];
        const overlapsConfirmed =
          confirmed && overlaps[i] !== undefined && d.startDate && d.endDate && d.endDate >= d.startDate
            ? rangesOverlap(d.startDate, d.endDate, confirmed.start, confirmed.end)
            : false;
        const focused = focusId != null && d.id === focusId;
        return (
          <div
            key={d.key}
            ref={focused ? focusRef : undefined}
            className={`planned-period-row${focused ? " planned-period-row-focused" : ""}`}
            data-planned-period-id={d.id ?? undefined}
            role="group"
            aria-label={`Planned period ${n}`}
          >
            <span className="planned-period-number">Planned period {n}</span>
            <label>
              Planned Start Date
              <input
                type="date"
                value={d.startDate}
                onChange={(e) => update(d.key, { startDate: e.target.value })}
                disabled={readOnly}
                aria-invalid={startErr ? true : undefined}
              />
              {startErr && <span className="field-error">{startErr}</span>}
            </label>
            <label>
              Planned End Date
              <input
                type="date"
                value={d.endDate}
                min={d.startDate || undefined}
                onChange={(e) => update(d.key, { endDate: e.target.value })}
                disabled={readOnly}
                aria-invalid={endErr ? true : undefined}
              />
              {endErr && <span className="field-error">{endErr}</span>}
            </label>
            {!readOnly && (
              <button
                type="button"
                className="planned-period-remove"
                onClick={() => onChange(drafts.filter((x) => x.key !== d.key))}
                aria-label={`Remove planned period ${n}`}
              >
                Remove
              </button>
            )}
            {rowErr && <span className="field-error planned-period-message">{rowErr}</span>}
            {overlaps[i].length > 0 && (
              <span className="planned-period-overlap planned-period-message" role="note">
                Overlaps planned period {overlaps[i].join(" and ")}. Both are kept exactly as entered.
              </span>
            )}
            {overlapsConfirmed && (
              <span className="field-hint planned-period-message">Overlaps the current employment dates (fine for a renewal; they stay unchanged).</span>
            )}
          </div>
        );
      })}

      {errors.plannedPeriods && <span className="field-error">{errors.plannedPeriods}</span>}

      {!readOnly && (
        <button
          type="button"
          className="planned-period-add"
          disabled={drafts.length >= MAX_PLANNED_PERIODS}
          onClick={() => onChange([...drafts, { key: newDraftKey(), id: null, startDate: "", endDate: "" }])}
        >
          + Add another planned period
        </button>
      )}
    </fieldset>
  );
}

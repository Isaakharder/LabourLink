// Planned employment / work-permit periods (server: lib/plannedPeriods.ts,
// migration 080). Planning only: never the confirmed Employment Start Date,
// Work Permit Expiry Date or End Different Date, and saving one never
// changes status, phone access, jobs, breaks, time entries or payroll.
//
// Shared by the Employees Directory form and the Employment Timeline editor
// (one set of stored records, one save path: POST/PATCH /api/employees), and
// by the timeline graph/table/exports. Dates are plain YYYY-MM-DD strings
// compared as strings — no time zone conversion anywhere.

export interface PlannedPeriod {
  id: string;
  startDate: string;
  endDate: string;
}

export const MAX_PLANNED_PERIODS = 20;

export const PLANNED_PERIODS_NOTE =
  "Planning only. These dates do not confirm an approved work permit or change current employment, payroll or phone access.";

// One editable row in a form. `key` is stable for React; `id` is the stored
// plan's id (null for a row added in this form).
export interface PlannedPeriodDraft {
  key: string;
  id: string | null;
  startDate: string;
  endDate: string;
}

let draftCounter = 0;
export function newDraftKey(): string {
  draftCounter += 1;
  return `new-${draftCounter}`;
}

export function toDrafts(periods: PlannedPeriod[] | undefined): PlannedPeriodDraft[] {
  return (periods ?? []).map((p) => ({ key: p.id, id: p.id, startDate: p.startDate, endDate: p.endDate }));
}

// True when the rows differ from what was loaded (added, removed, edited).
export function draftsChanged(drafts: PlannedPeriodDraft[], loaded: PlannedPeriod[] | undefined): boolean {
  const original = loaded ?? [];
  if (drafts.length !== original.length) return true;
  return drafts.some((d, i) => d.id !== original[i].id || d.startDate !== original[i].startDate || d.endDate !== original[i].endDate);
}

// The request body shape (the complete list).
export function draftsToPayload(drafts: PlannedPeriodDraft[]) {
  return drafts.map((d) => ({ ...(d.id ? { id: d.id } : {}), startDate: d.startDate, endDate: d.endDate }));
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function isCalendarDate(v: string): boolean {
  if (!DATE_RE.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

// Same rules and keys the server uses ("plannedPeriods.<i>.startDate|endDate").
export function plannedPeriodErrors(drafts: PlannedPeriodDraft[]): Record<string, string> {
  const errors: Record<string, string> = {};
  if (drafts.length > MAX_PLANNED_PERIODS) errors.plannedPeriods = `An employee can have at most ${MAX_PLANNED_PERIODS} planned periods`;
  const seen = new Map<string, number>();
  drafts.forEach((d, i) => {
    const key = `plannedPeriods.${i}`;
    if (!d.startDate) errors[`${key}.startDate`] = "Enter the Planned Start Date";
    else if (!isCalendarDate(d.startDate)) errors[`${key}.startDate`] = "Planned Start Date must be a real date";
    if (!d.endDate) errors[`${key}.endDate`] = "Enter the Planned End Date";
    else if (!isCalendarDate(d.endDate)) errors[`${key}.endDate`] = "Planned End Date must be a real date";
    if (errors[`${key}.startDate`] || errors[`${key}.endDate`]) return;
    if (d.endDate < d.startDate) {
      errors[`${key}.endDate`] = "Planned End Date can't be before the Planned Start Date";
      return;
    }
    const dup = seen.get(`${d.startDate}|${d.endDate}`);
    if (dup !== undefined) {
      errors[`${key}.startDate`] = `Same dates as planned period ${dup + 1}: remove one of them`;
      return;
    }
    seen.set(`${d.startDate}|${d.endDate}`, i);
  });
  return errors;
}

// Inclusive ranges; a null end is open-ended (ongoing).
export function rangesOverlap(aStart: string, aEnd: string | null, bStart: string, bEnd: string | null): boolean {
  return aStart <= (bEnd ?? "9999-12-31") && bStart <= (aEnd ?? "9999-12-31");
}

// For each complete row, the 1-based numbers of the other rows it overlaps.
// Overlaps are allowed: shown as a warning, never merged or moved.
export function draftOverlaps(drafts: { startDate: string; endDate: string }[]): number[][] {
  const complete = (d: { startDate: string; endDate: string }) =>
    isCalendarDate(d.startDate) && isCalendarDate(d.endDate) && d.endDate >= d.startDate;
  return drafts.map((d, i) =>
    complete(d) ? drafts.flatMap((o, j) => (j !== i && complete(o) && rangesOverlap(d.startDate, d.endDate, o.startDate, o.endDate) ? [j + 1] : [])) : []
  );
}

export function formatPlannedPeriod(p: { startDate: string; endDate: string }): string {
  return `${p.startDate} to ${p.endDate}`;
}

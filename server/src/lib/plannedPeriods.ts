// Planned employment / work-permit periods (080_employee_planned_periods.sql).
//
// Planning only: these rows are never read by anything that decides who is
// employed, active, paired, paid or clocked in. They're edited through the
// same Administrator-only employee save as the confirmed dates (POST and
// PATCH /api/employees, routes/employees.ts), from either the Employees
// Directory form or the Employment Timeline editor — one set of stored
// records, one save path.
//
// Every date is a plain YYYY-MM-DD string; "today" is always passed in by
// the caller (calendarDateInAppTimezone, America/Toronto), so everything
// here except the two DB helpers is a pure function.
import { Pool, PoolClient } from "pg";

export const MAX_PLANNED_PERIODS = 20;

export const PLANNED_PERIODS_CHANGED_MESSAGE =
  "Someone else changed this employee's planned periods after you opened them. Nothing was saved. Close and reopen to see the latest plans.";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A real calendar date only ("2027-02-29" and "2026-04-31" are refused).
export function isCalendarDate(v: unknown): v is string {
  if (typeof v !== "string" || !DATE_RE.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export interface PlannedPeriodInput {
  // Present = an existing plan being kept/edited; absent = a new plan.
  id: string | null;
  startDate: string;
  endDate: string;
}

export interface PlannedPeriod {
  id: string;
  startDate: string;
  endDate: string;
}

// Field errors are keyed "plannedPeriods.<index>.startDate|endDate" (index
// in the submitted list) so both forms can show each message beside its own
// input; a list-level problem uses the key "plannedPeriods".
export function parsePlannedPeriods(raw: unknown): { errors: Record<string, string> } | { periods: PlannedPeriodInput[] } {
  if (!Array.isArray(raw)) return { errors: { plannedPeriods: "Planned periods must be a list" } };
  if (raw.length > MAX_PLANNED_PERIODS) {
    return { errors: { plannedPeriods: `An employee can have at most ${MAX_PLANNED_PERIODS} planned periods` } };
  }
  const errors: Record<string, string> = {};
  const periods: PlannedPeriodInput[] = [];
  const seenIds = new Set<string>();
  const seenDates = new Map<string, number>();
  raw.forEach((item, i) => {
    const key = `plannedPeriods.${i}`;
    const o = (item ?? {}) as Record<string, unknown>;
    let id: string | null = null;
    if (o.id != null && o.id !== "") {
      if (typeof o.id !== "string" || !UUID_RE.test(o.id) || seenIds.has(o.id)) {
        errors[key] = "Invalid planned period";
        return;
      }
      id = o.id;
      seenIds.add(id);
    }
    const start = o.startDate;
    const end = o.endDate;
    if (start == null || start === "") errors[`${key}.startDate`] = "Enter the Planned Start Date";
    else if (!isCalendarDate(start)) errors[`${key}.startDate`] = "Planned Start Date must be a real date (YYYY-MM-DD)";
    if (end == null || end === "") errors[`${key}.endDate`] = "Enter the Planned End Date";
    else if (!isCalendarDate(end)) errors[`${key}.endDate`] = "Planned End Date must be a real date (YYYY-MM-DD)";
    if (errors[`${key}.startDate`] || errors[`${key}.endDate`]) return;
    const s = start as string;
    const e = end as string;
    if (e < s) {
      errors[`${key}.endDate`] = "Planned End Date can't be before the Planned Start Date";
      return;
    }
    const dupOf = seenDates.get(`${s}|${e}`);
    if (dupOf !== undefined) {
      errors[`${key}.startDate`] = `Same dates as planned period ${dupOf + 1}: remove one of them`;
      return;
    }
    seenDates.set(`${s}|${e}`, i);
    periods.push({ id, startDate: s, endDate: e });
  });
  if (Object.keys(errors).length) return { errors };
  return { periods };
}

// Inclusive ranges overlap when each starts on or before the other's last day.
export function rangesOverlap(aStart: string, aEnd: string | null, bStart: string, bEnd: string | null): boolean {
  return aStart <= (bEnd ?? "9999-12-31") && bStart <= (aEnd ?? "9999-12-31");
}

// For display: which other plans (1-based positions in start order) each
// plan overlaps. Overlaps are allowed and flagged, never merged or moved.
export function plannedOverlaps(periods: { startDate: string; endDate: string }[]): number[][] {
  return periods.map((p, i) =>
    periods.flatMap((q, j) => (j !== i && rangesOverlap(p.startDate, p.endDate, q.startDate, q.endDate) ? [j + 1] : []))
  );
}

// Has a plan that hasn't ended yet (its last day is today or later).
export function hasCurrentOrFuturePlan(periods: { endDate: string }[], today: string): boolean {
  return periods.some((p) => p.endDate >= today);
}

// SQL fragment: one row per employee `e` with its plans (in start order) and
// the stale-edit token. Used by the employee and timeline reads, so both
// forms load the same records and the same token.
export const PLANNED_PERIODS_LATERAL = `
  left join lateral (
    select coalesce(json_agg(json_build_object(
             'id', pp.id,
             'startDate', to_char(pp.start_date, 'YYYY-MM-DD'),
             'endDate', to_char(pp.end_date, 'YYYY-MM-DD'))
           order by pp.start_date, pp.end_date, pp.id), '[]'::json) as planned_periods,
           md5(coalesce(string_agg(pp.id::text || ':' || pp.version, ',' order by pp.id), '')) as planned_periods_version
    from employee_planned_periods pp
    where pp.employee_id = e.id
  ) ppl on true
`;

type Db = Pool | PoolClient;

async function currentVersion(db: Db, employeeId: string): Promise<string> {
  const { rows } = await db.query(
    `select md5(coalesce(string_agg(id::text || ':' || version, ',' order by id), '')) as v
     from employee_planned_periods where employee_id = $1`,
    [employeeId]
  );
  return rows[0].v;
}

export class PlannedPeriodsConflictError extends Error {
  constructor() {
    super(PLANNED_PERIODS_CHANGED_MESSAGE);
  }
}

// Replaces an employee's plans with `periods` (the complete list the form
// shows), inside the caller's transaction, after the caller has locked the
// employee row. `expectedVersion` is the token the form was loaded with
// (null for a brand-new employee): if any plan was added, edited or removed
// since, nothing is written and PlannedPeriodsConflictError is thrown.
// Unchanged plans aren't touched (their version stays the same). Every
// insert/update/delete gets a history row. Touches no other table.
export async function replacePlannedPeriods(
  client: PoolClient,
  employeeId: string,
  periods: PlannedPeriodInput[],
  expectedVersion: string | null,
  actorId: string
): Promise<void> {
  if (expectedVersion !== null && (await currentVersion(client, employeeId)) !== expectedVersion) {
    throw new PlannedPeriodsConflictError();
  }
  const { rows: stored } = await client.query(
    `select id, to_char(start_date, 'YYYY-MM-DD') as start_date, to_char(end_date, 'YYYY-MM-DD') as end_date
     from employee_planned_periods where employee_id = $1 for update`,
    [employeeId]
  );
  const byId = new Map(stored.map((r) => [r.id as string, r]));
  for (const p of periods) {
    // An id that isn't this employee's (or was removed meanwhile) — the
    // token check above normally catches the latter first.
    if (p.id && !byId.has(p.id)) throw new PlannedPeriodsConflictError();
  }
  const keep = new Set(periods.filter((p) => p.id).map((p) => p.id as string));
  const snapshot = (id: string, start: string, end: string) => ({ id, startDate: start, endDate: end });

  // Deletes first, then edits, then inserts: lets a removed plan's dates be
  // reused by another row in the same save without tripping the
  // no-duplicates constraint midway.
  for (const r of stored) {
    if (keep.has(r.id)) continue;
    await client.query(`delete from employee_planned_periods where id = $1`, [r.id]);
    await recordHistory(client, r.id, employeeId, "deleted", snapshot(r.id, r.start_date, r.end_date), null, actorId);
  }
  const edits = periods.filter((p) => {
    const r = p.id ? byId.get(p.id) : null;
    return r && (r.start_date !== p.startDate || r.end_date !== p.endDate);
  });
  // Two kept plans swapping dates would collide midway: park the edited
  // rows on placeholder dates first (a deferred check in one statement).
  if (edits.length > 1) {
    await client.query(
      `update employee_planned_periods
       set start_date = date '0001-01-01' + (n.rn - 1)::int, end_date = date '0001-01-01' + (n.rn - 1)::int
       from (select id as pid, row_number() over (order by id) as rn from employee_planned_periods where id = any($1::uuid[])) n
       where id = n.pid`,
      [edits.map((p) => p.id)]
    );
  }
  for (const p of edits) {
    const r = byId.get(p.id as string);
    await client.query(
      `update employee_planned_periods
       set start_date = $2, end_date = $3, version = version + 1, updated_by_employee_id = $4, updated_at = now()
       where id = $1`,
      [p.id, p.startDate, p.endDate, actorId]
    );
    await recordHistory(client, p.id as string, employeeId, "updated", snapshot(r.id, r.start_date, r.end_date), snapshot(r.id, p.startDate, p.endDate), actorId);
  }
  for (const p of periods.filter((x) => !x.id)) {
    const { rows } = await client.query(
      `insert into employee_planned_periods (employee_id, start_date, end_date, created_by_employee_id, updated_by_employee_id)
       values ($1, $2, $3, $4, $4) returning id`,
      [employeeId, p.startDate, p.endDate, actorId]
    );
    await recordHistory(client, rows[0].id, employeeId, "created", null, snapshot(rows[0].id, p.startDate, p.endDate), actorId);
  }
}

async function recordHistory(
  client: PoolClient,
  plannedPeriodId: string,
  employeeId: string,
  changeType: "created" | "updated" | "deleted",
  oldValue: object | null,
  newValue: object | null,
  actorId: string
) {
  await client.query(
    `insert into employee_planned_period_history (planned_period_id, employee_id, change_type, old_value, new_value, changed_by_employee_id)
     values ($1, $2, $3, $4, $5, $6)`,
    [
      changeType === "deleted" ? null : plannedPeriodId,
      employeeId,
      changeType,
      oldValue ? JSON.stringify(oldValue) : null,
      newValue ? JSON.stringify(newValue) : null,
      actorId,
    ]
  );
}

// Postgres unique_violation on uq_employee_planned_periods_dates: two saves
// racing to add the same dates. The loser gets the stale-edit answer.
export function isPlannedDuplicateViolation(err: unknown): boolean {
  const e = err as { code?: string; constraint?: string } | null;
  return e?.code === "23505" && e.constraint === "uq_employee_planned_periods_dates";
}

import { Router } from "express";
import { pool } from "../db";
import { BREAK_REVIEWED_SQL, breakNeedsReview } from "../lib/breakOverlap";
import { asyncHandler } from "../lib/asyncHandler";
import { requireAuth, requireRole } from "../middleware/auth";
import { getSignedPhotoUrl, getSignedPhotoUrls } from "../lib/storage";
import {
  calendarDateInAppTimezone,
  formatTimeInAppTimezone,
  getDayBoundsUtc,
  APP_TIMEZONE,
  parseTimeParts,
  zonedWallTimeToUtc,
} from "../lib/timezone";
import { groupIntoActivityRuns, RunSegment } from "../lib/activityRuns";
import { aggregateDensitySpeed } from "../lib/densitySpeed";
import { computeWorkdayTotals, groupByEmployeeDay, WorkdayBoundaryEntry, WorkdayTotalsOptions } from "../lib/workdayTotals";
import { loadWorkdayTotalsOptions } from "../lib/payrollSettings";
import { describeOccurrenceReview } from "../lib/breakOccurrenceReviews";
import { CandidateRun, getRolloverPriorDurationSeconds, getUnresolvedRunsForRows } from "../lib/rowCompletionCandidates";
import {
  loadCarrierOptions,
  loadEmployeeActivitiesWithQuestions,
  loadGreenhouseRowOptions,
  resolveDensitySnapshot,
  validateActivityAndAnswers,
} from "../lib/activitySelection";
import {
  applyBreakInsertionPlan,
  describeConflict,
  findOverlappingEntry,
  insertBreakEntry,
  lockEmployeeForManualEntry,
  planActivityInsertion,
  planBreakInsertion,
  BreakInsertionPlan,
} from "../lib/manualTimeEntries";
import { PoolClient } from "pg";
import { createHash } from "crypto";

const router = Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EDIT_ROLES = ["Administrator", "Manager", "Supervisor"];

// Same minimum as the existing deletion-reason requirement (POST
// .../delete below) — one consistent bar for "a real reason was typed,"
// not a stricter one just because this is newer.
const MIN_REASON_LENGTH = 3;

function isValidReason(v: unknown): v is string {
  return typeof v === "string" && v.trim().length >= MIN_REASON_LENGTH;
}

// Corrections (end-time, break start/end, work-start below) no longer
// collect a typed reason from the caller — the Inputs page's "Reason for
// correction" modal was removed. The audit trail requirement (schema and
// downstream reporting both still expect a non-empty reason on every
// time_entry_corrections row) is preserved by always writing this fixed,
// server-generated string instead of trusting client-supplied text.
// Deletion (POST .../delete below, both activity-run and break) is a
// separate, unrelated flow from the corrections above, but neither the
// Inputs page's activity-log nor break deletion modal collects a typed
// reason from the caller anymore (confirmation only) — both use this same
// "fixed, server-generated string" approach instead.
const AUTO_CORRECTION_REASON = "Time corrected from Inputs page";
const ACTIVITY_LOG_DELETION_REASON = "Activity log deleted from Inputs page";
const BREAK_DELETION_REASON = "Break deleted from Inputs page";
// A work entry a manually-added break turned out to completely cover (see
// planBreakInsertion) is removed the same way any other admin-initiated
// deletion is — this is that deletion's fixed, server-generated reason,
// same "system-generated string, not trusted client text" convention as
// AUTO_CORRECTION_REASON/BREAK_DELETION_REASON above.
const BREAK_SPLIT_DELETION_REASON = "Removed — fully covered by a manually added break";
// POST /breaks (below) no longer collects a typed reason from the caller —
// the Add Break modal's "Reason" field was removed. Same "fixed,
// server-generated string" convention as AUTO_CORRECTION_REASON and the
// others above, so the audit trail (creation_reason is still non-null on
// every row) is preserved without trusting client-supplied text.
const BREAK_MANUAL_ADD_REASON = "Break manually added from Inputs page.";
// PATCH /breaks/:id (below) reuses planBreakInsertion's own trim/split/
// delete classification against the CORRECTED [start, end) range — these
// mirror BREAK_SPLIT_DELETION_REASON/BREAK_MANUAL_ADD_REASON above with
// wording specific to a correction rather than a new break, so an admin
// reading the audit trail can tell which action actually caused a given
// row's trim/split/deletion.
const BREAK_CORRECTION_SPLIT_DELETION_REASON = "Removed — fully covered by a corrected break";
const BREAK_CORRECTION_SPLIT_REASON = "Activity continuation created by a break correction";
// PATCH /activity-runs/:id/correction below (computeActivityRunCorrectionPlan)
// reuses these fixed, server-generated reasons for the various effects a
// general start/end activity-time correction can produce — mirroring the
// break-correction reasons above, one string per distinct kind of effect so
// an admin reading the audit trail can tell what actually happened.
// A segment of the run BEING CORRECTED that ends up entirely outside the
// new [start, end) range (a "shortening" that leaves an earlier or later
// fragment with nothing left to cover).
const ACTIVITY_CORRECTION_OUTSIDE_RANGE_REASON = "Removed — outside the corrected time range";
// A DIFFERENT activity's entry the corrected range now completely covers.
const ACTIVITY_CORRECTION_FOREIGN_COVERED_REASON = "Removed — fully covered by a time correction";
// A brand-new segment filling a gap inside the corrected range for the
// activity BEING CORRECTED — either the range expanded into empty time, or
// a break split it in two and this is the resumed half.
const ACTIVITY_CORRECTION_GAP_FILL_REASON = "Activity continuation created by a time correction";
// The resumed remainder of a DIFFERENT activity's entry that the corrected
// range split in two (it used to fully contain the corrected range).
const ACTIVITY_CORRECTION_FOREIGN_SPLIT_REASON = "Continuation created — split by an overlapping time correction";

function trimOrNull(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length ? t : null;
}

function isValidDate(v: unknown): v is string {
  return typeof v === "string" && DATE_RE.test(v) && !isNaN(Date.parse(v));
}

// Picker data for the Add work start / Add activity modals — the exact
// same employee-scoped activities+questions shape and rules the mobile app
// itself uses (activitySelection.ts), just reached with admin auth instead
// of a paired device. Deliberately scoped to the employee's own active
// group assignments, not every activity that exists: an administrator can
// still only manually log what that employee was actually authorized to
// do, keeping a manually-added entry indistinguishable in meaning from one
// the employee could have logged themselves.
router.get(
  "/employee-activities",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const employeeId = req.query.employeeId as string | undefined;
    if (!employeeId || !UUID_RE.test(employeeId)) {
      return res.status(400).json({ error: "A valid employeeId is required" });
    }
    res.json(await loadEmployeeActivitiesWithQuestions(pool, employeeId));
  })
);

// Row/carrier picker data for the same modals — identical shape/scope to
// the mobile pickers (activitySelection.ts), reached with admin auth.
router.get(
  "/greenhouse-rows",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (_req, res) => {
    res.json({ lands: await loadGreenhouseRowOptions(pool) });
  })
);

router.get(
  "/carriers",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (_req, res) => {
    res.json({ carriers: await loadCarrierOptions(pool) });
  })
);

// Break-type picker data for the Add break modal — the employee's own
// assigned break profile's active scheduled items, the same set a phone's
// fixed-break match would consider (mobileTime.ts's loadActiveFixedItems).
// A dedicated endpoint rather than reusing GET /api/break-profiles/:id:
// that route is Administrator/Manager only, while a Supervisor can edit
// Inputs (EDIT_ROLES) and still needs this picker.
router.get(
  "/employee-break-items",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const employeeId = req.query.employeeId as string | undefined;
    if (!employeeId || !UUID_RE.test(employeeId)) {
      return res.status(400).json({ error: "A valid employeeId is required" });
    }
    const empRes = await pool.query(
      `select bp.id, bp.name
       from employees e
       join break_profiles bp on bp.id = e.break_profile_id and bp.is_active = true
       where e.id = $1`,
      [employeeId]
    );
    const profile = empRes.rows[0];
    if (!profile) {
      return res.json({ breakProfile: null, items: [] });
    }
    const { rows } = await pool.query(
      `select id, name, to_char(start_time, 'HH24:MI:SS') as start_time,
              to_char(end_time, 'HH24:MI:SS') as end_time, is_paid
       from break_profile_items
       where break_profile_id = $1 and is_active = true
       order by sort_order`,
      [profile.id]
    );
    res.json({
      breakProfile: { id: profile.id, name: profile.name },
      items: rows.map((r) => ({
        id: r.id,
        name: r.name,
        startTime: r.start_time,
        endTime: r.end_time,
        isPaid: r.is_paid,
      })),
    });
  })
);

// Supervisor can't call GET /api/employees (Administrator/Manager only,
// and it returns far more PII than a picker needs) — this is a minimal,
// purpose-built list for the Inputs page's employee panel.
//
// Scoped to the selected date's actual time-entry data, not is_active —
// deliberately NOT the same "active employees" list GET /api/employees
// returns. Real incident this fixes: an admin reviewing a past date saw
// every currently-active employee, including ones who never worked that
// day, mixed in with (and outnumbering) the ones who actually had logs to
// review; a since-deactivated employee who genuinely worked the selected
// day disappeared from the list entirely, hiding real history behind their
// current status. "Has at least one non-deleted time_entries row that day"
// (open work, open break, or a completed entry — entry_type doesn't matter,
// any of them means the employee showed up) is the only test now: is_active
// plays no part, so a deactivated employee with logs on this date stays
// visible, and an active employee with none for this date does not appear.
// One batch query for every employee GET /employees is about to return,
// never one query per employee — the same "raw entries, computed in
// application code" shape reportQueries.ts's getPayrollReportData already
// uses for the identical authoritative-total problem across many
// employees, reused here rather than reimplemented so the Inputs sidebar's
// per-employee total can never quietly disagree with Payroll's or the
// per-employee Daily view's own workedSeconds. Deliberately does NOT run
// reconcileMidnightCutoff/reconcileEmployeeBreaks per employee first (both
// GET /daily does for the ONE employee currently open) — doing that here
// would mean a write-triggering side effect per row in the list, exactly
// the per-employee-request/N+1 shape this function exists to avoid. The
// tradeoff: a scheduled break an employee is mid-way through, that hasn't
// been reconciled into a real break row yet, still reads as worked time
// here until that employee's own Daily view is opened (which reconciles
// and persists it) or the next reconciling event touches their day —  a
// narrow, self-correcting staleness window, not a wrong formula.
// "Has work recorded on this day": a non-deleted work entry (phone, manual,
// finished or still in progress — breaks don't count) for e.id starting
// within [$1, $2), the date's getDayBoundsUtc bounds. Shared by GET
// /employees' workingTotals, the "Add employee to this day" picker and POST
// /activities' addEmployeeToDay save-time recheck, so they can never
// disagree about who worked that day.
const WORK_ON_DATE_EXISTS_SQL = `exists (
  select 1 from time_entries te
  where te.employee_id = e.id and te.entry_type = 'work' and te.deleted_at is null
    and te.started_at >= $1 and te.started_at < $2
)`;

export interface WorkingTotals {
  total: number;
  // Every configured Employee Group (alphabetical, zeros included), then
  // Ungrouped (id null) only when someone ungrouped worked.
  groups: { id: string | null; name: string; count: number }[];
}

// The Inputs header's "Employees working" totals for one date: distinct
// employees with work recorded that day (WORK_ON_DATE_EXISTS_SQL), by their
// current Employee Group — the same group assignment the sidebar headings
// use. Like the sidebar, is_active plays no part (a since-deactivated
// employee who worked that day still counts). Independent of the sidebar's
// search filter.
async function loadWorkingTotals(start: Date, end: Date): Promise<WorkingTotals> {
  const [groupsRes, countsRes] = await Promise.all([
    pool.query(`select id, name from employee_groups`),
    pool.query(
      `select e.employee_group_id, count(*)::int as count
       from employees e
       where ${WORK_ON_DATE_EXISTS_SQL}
       group by e.employee_group_id`,
      [start, end]
    ),
  ]);
  const counts = new Map<string | null, number>();
  for (const r of countsRes.rows) counts.set(r.employee_group_id, r.count);
  const groups: WorkingTotals["groups"] = groupsRes.rows
    .map((g) => ({ id: g.id as string | null, name: g.name as string, count: counts.get(g.id) ?? 0 }))
    .sort((a, b) => a.name.localeCompare(b.name) || String(a.id).localeCompare(String(b.id)));
  const ungrouped = counts.get(null) ?? 0;
  if (ungrouped > 0) groups.push({ id: null, name: "Ungrouped", count: ungrouped });
  let total = 0;
  for (const c of counts.values()) total += c;
  return { total, groups };
}

async function loadPaidSecondsByEmployee(
  employeeIds: string[],
  date: string,
  start: Date,
  end: Date
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (employeeIds.length === 0) return result;

  const { rows: entryRows } = await pool.query(
    `select employee_id, entry_type, started_at, ended_at, is_paid
     from time_entries
     where employee_id = any($1::uuid[])
       and started_at >= $2 and started_at < $3
       and deleted_at is null`,
    [employeeIds, start, end]
  );

  interface RawEntry extends WorkdayBoundaryEntry {
    employeeId: string;
  }
  const workdayTotalsOptions = await loadWorkdayTotalsOptions();
  const rawEntries: RawEntry[] = entryRows.map((r) => ({
    employeeId: r.employee_id,
    entryType: r.entry_type,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    isPaid: r.is_paid,
  }));

  for (const [key, entries] of groupByEmployeeDay(rawEntries)) {
    // groupByEmployeeDay keys by `${employeeId}:${calendarDateInAppTimezone}`
    // — a UUID never contains ":", so splitting on it back out is safe.
    // Every entry here was already scoped to `date`'s own UTC bounds above,
    // so the date half always resolves back to `date` itself.
    const employeeId = key.slice(0, key.indexOf(":"));
    try {
      const totals = computeWorkdayTotals(entries, new Date(), workdayTotalsOptions);
      // Paid breaks are already folded into workedSeconds (see
      // workdayTotals.ts) — "paid hours" is workedSeconds directly, the
      // same convention Payroll's own paidSeconds field uses.
      result.set(employeeId, Math.round(totals.workedSeconds));
    } catch (err) {
      // One employee's malformed/unexpected entry shape must never take
      // down the whole employee list — this employee is simply left out of
      // the returned map (the route handler below turns "absent from the
      // map" into paidSeconds: null, i.e. "unavailable," never a silent 0 —
      // a genuine zero-hour day is a real, successfully-computed answer and
      // must stay visually distinct from "couldn't be computed"). Every
      // other employee in this same response is unaffected.
      console.error(`[inputs] loadPaidSecondsByEmployee: failed to compute totals for employee ${employeeId}`, err);
    }
  }
  return result;
}

router.get(
  "/employees",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const date = req.query.date as string | undefined;
    if (!isValidDate(date)) {
      return res.status(400).json({ error: "A valid date (YYYY-MM-DD) is required" });
    }
    const search = trimOrNull(req.query.search as string);
    const { start, end } = getDayBoundsUtc(date);
    const params: unknown[] = [start, end];
    const conditions = [
      `exists (
         select 1 from time_entries te
         where te.employee_id = e.id
           and te.started_at >= $1 and te.started_at < $2
           and te.deleted_at is null
       )`,
    ];
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      conditions.push(`lower(e.first_name || ' ' || e.last_name) like $${params.length}`);
    }

    const { rows } = await pool.query(
      `select e.id, e.first_name, e.last_name, e.profile_photo_path, e.employee_group_id, eg.name as employee_group_name
       from employees e
       left join employee_groups eg on eg.id = e.employee_group_id
       where ${conditions.join(" and ")}
       order by e.first_name, e.last_name`,
      params
    );

    const photoPaths = rows.filter((r) => r.profile_photo_path).map((r) => r.profile_photo_path);
    // Both independent of each other and of everything above — kicked off
    // together rather than one after the other, same "overlap unrelated
    // work" convention GET /daily already uses for its own photo URL call.
    const photoUrlPromise = getSignedPhotoUrls(photoPaths);
    // Caught here, not just inside loadPaidSecondsByEmployee's own per-
    // employee try/catch — this covers the batch query itself failing
    // (e.g. a transient DB error), not only one employee's computation
    // blowing up. Either way, the roster (names/photos) the admin actually
    // needs to pick an employee must never fail to load just because the
    // paid-hours *total* couldn't be computed — every row falls back to
    // "unavailable" (an empty map — see below) rather than failing the
    // whole request.
    const paidSecondsPromise = loadPaidSecondsByEmployee(
      rows.map((r) => r.id),
      date,
      start,
      end
    ).catch((err) => {
      console.error("[inputs] GET /employees: loadPaidSecondsByEmployee failed, every row will show as unavailable", err);
      return new Map<string, number>();
    });
    // Header totals: the whole date, never narrowed by `search`.
    const workingTotalsPromise = loadWorkingTotals(start, end);
    const [urlMap, paidSecondsByEmployee, workingTotals] = await Promise.all([
      photoUrlPromise,
      paidSecondsPromise,
      workingTotalsPromise,
    ]);

    res.json({
      workingTotals,
      employees: rows.map((r) => ({
        id: r.id,
        firstName: r.first_name,
        lastName: r.last_name,
        photoUrl: r.profile_photo_path ? urlMap.get(r.profile_photo_path) ?? null : null,
        // null means "couldn't be computed" (a per-employee failure inside
        // loadPaidSecondsByEmployee, or the whole batch query failing above)
        // — distinct from a genuine, successfully-computed 0. Every
        // employee this route returns has at least one non-deleted entry
        // that day (see the EXISTS filter above), so absence from the map
        // only ever means a real failure, never "nothing to compute."
        paidSeconds: paidSecondsByEmployee.has(r.id) ? paidSecondsByEmployee.get(r.id)! : null,
        // Employee Group, for the sidebar's group headings; null = Ungrouped.
        employeeGroup: r.employee_group_id ? { id: r.employee_group_id, name: r.employee_group_name } : null,
      })),
    });
  })
);

// Picker data for the sidebar's "Add employee to this day" modal: ACTIVE
// employees with no work recorded on `date` — no non-deleted work entry
// (phone, manual or still in progress) starting within the date's
// organization-timezone day bounds (getDayBoundsUtc, same as GET /employees
// and GET /daily). Anyone who already has work that day is edited from their
// own day instead. Active only, because POST /activities rejects an inactive
// employee anyway. Same minimal shape as GET /employees (no PII beyond a
// name), for the same Supervisor-can't-call-GET-/api/employees reason.
// creation_reason for entries saved by "Add employee to this day", which has
// no Reason field. created_by_employee_id and created_at still record who
// added the entry and when, and drive the Manual label.
const ADD_EMPLOYEE_TO_DAY_REASON = "Added manually through Inputs";

router.get(
  "/employee-options",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const date = req.query.date as string | undefined;
    if (!isValidDate(date)) {
      return res.status(400).json({ error: "A valid date (YYYY-MM-DD) is required" });
    }
    const { start, end } = getDayBoundsUtc(date);
    const { rows } = await pool.query(
      `select e.id, e.first_name, e.last_name, e.employee_group_id, eg.name as employee_group_name
       from employees e
       left join employee_groups eg on eg.id = e.employee_group_id
       where e.is_active = true
         and not ${WORK_ON_DATE_EXISTS_SQL}
       order by e.first_name, e.last_name, e.id`,
      [start, end]
    );
    res.json({
      employees: rows.map((r) => ({
        id: r.id,
        firstName: r.first_name,
        lastName: r.last_name,
        employeeGroup: r.employee_group_id ? { id: r.employee_group_id, name: r.employee_group_name } : null,
      })),
    });
  })
);

router.get(
  "/daily",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const __t0 = Date.now();
    const employeeId = req.query.employeeId as string | undefined;
    const date = req.query.date as string | undefined;
    if (!employeeId || !UUID_RE.test(employeeId)) {
      return res.status(400).json({ error: "A valid employeeId is required" });
    }
    if (!isValidDate(date)) {
      return res.status(400).json({ error: "A valid date (YYYY-MM-DD) is required" });
    }

    // is_active/break_profile_id are selected here (not just the fields
    // this response itself needs) so reconcileEmployeeBreaks below can
    // reuse this same row instead of re-querying the employee a few
    // milliseconds later for the identical two columns — see its own
    // KnownEmployeeBreakInfo comment.
    const empRes = await pool.query(
      "select id, first_name, last_name, profile_photo_path, is_active, break_profile_id from employees where id = $1",
      [employeeId]
    );
    const employee = empRes.rows[0];
    if (!employee) return res.status(404).json({ error: "Employee not found" });

    // Signing the employee's photo URL is a real external Supabase Storage
    // API call (getSignedPhotoUrl — cached, but still a real request on a
    // cache miss) with no dependency on anything below: kicked off now, in
    // parallel with reconciliation and every query that follows, and only
    // awaited once when the response is finally assembled. Previously this
    // ran strictly after everything else, adding its full latency on top
    // instead of overlapping it — see the Inputs employee-switch
    // performance investigation.
    const photoUrlPromise = employee.profile_photo_path ? getSignedPhotoUrl(employee.profile_photo_path) : null;

    // Reading a day never writes: no midnight cut-off and no automatic
    // breaks happen here (2026-11-28). The midnight cut-off runs from its
    // scheduled job and every phone request (midnightCutoff.ts); automatic
    // breaks and scheduled-break resumes run from the auto-breaks worker
    // (autoBreakWorker.ts). So opening Inputs, for any date, can never create
    // or change a break.

    console.log(`[timing] daily reconcile+empRes done: ${Date.now() - __t0}ms`);

    const { start, end } = getDayBoundsUtc(date);
    // Not filtered on activities.is_active — activities are never
    // hard-deleted, only deactivated, so filtering here would silently hide
    // legitimate history against a since-deactivated activity.
    // Not filtered on greenhouse_rows.deleted_at/greenhouse_phases.is_active
    // either — same "history always resolves" convention as the
    // unfiltered activities join above.
    const { rows: entryRows } = await pool.query(
      `select te.id, te.entry_type, te.activity_id, te.started_at, te.ended_at,
              te.break_profile_item_id, te.source, te.is_paid, te.greenhouse_row_id, te.carrier_id,
              te.auto_closed_at, te.density_type, te.density_count_per_row, te.actual_started_at,
              te.actual_ended_at, te.created_by_employee_id, te.creation_reason, te.rollover_of_entry_id,
              case when te.entry_type = 'break' and te.ended_at is not null then ${BREAK_REVIEWED_SQL("te")} else false end as break_reviewed,
              cb.first_name as created_by_first_name, cb.last_name as created_by_last_name,
              a.name as activity_name, a.normal_speed, a.speed_unit, a.density_source, a.minimum_duration_minutes,
              bpi.name as break_item_name,
              gr.row_number, gphase.name as row_phase_name,
              c.name as carrier_name
       from time_entries te
       left join activities a on a.id = te.activity_id
       left join break_profile_items bpi on bpi.id = te.break_profile_item_id
       left join greenhouse_rows gr on gr.id = te.greenhouse_row_id
       left join greenhouse_phases gphase on gphase.id = gr.phase_id
       left join carriers c on c.id = te.carrier_id
       left join employees cb on cb.id = te.created_by_employee_id
       where te.employee_id = $1 and te.started_at >= $2 and te.started_at < $3 and te.deleted_at is null
       order by te.started_at asc`,
      [employeeId, start, end]
    );
    console.log(`[timing] daily entryRows fetch: ${Date.now() - __t0}ms (${entryRows.length} rows)`);

    // Provenance evidence for the "Corrected" badge (distinct from
    // "Rounded" — see workdayTotals.ts's header comment on the Reynaldo
    // bug this whole file's investigation started from). A correction
    // route (PATCH .../end-time, the automatic run-extension after a
    // deletion, etc.) always nulls actual_started_at/actual_ended_at once
    // it overwrites a boundary — correctly stops a stale "Rounded" badge
    // from pointing at a tap time that no longer describes anything — but
    // that must never mean the fact "an administrator/the system corrected
    // this" is lost entirely: time_entry_corrections already keeps that
    // full audit trail forever, just not previously surfaced here. Keyed by
    // `${time_entry_id}:${field_name}`, most-recent correction only (a
    // field corrected more than once still just shows as "Corrected" once,
    // from its latest old value) — same "own the audit trail, not just a
    // symptom flag" reasoning actual_started_at/actual_ended_at already
    // used for Rounded.
    const entryIds = entryRows.map((r) => r.id);
    const correctedFromMap = new Map<string, string>();
    if (entryIds.length > 0) {
      const { rows: correctionRows } = await pool.query(
        `select distinct on (time_entry_id, field_name) time_entry_id, field_name, old_value
         from time_entry_corrections
         where time_entry_id = any($1::uuid[]) and field_name in ('started_at', 'ended_at')
         order by time_entry_id, field_name, changed_at desc`,
        [entryIds]
      );
      for (const c of correctionRows) {
        // old_value is TEXT, and every SYSTEM-generated correction (a
        // midnight-cutoff close, a daily-cutoff close, or — historically —
        // a midnight-rollover close) writes the literal 4-character string
        // "null" here — not SQL NULL — to keep a human-readable audit trail
        // of "there was no previous value" (see midnightCutoff.ts/
        // dailyCutoff.ts's own inserts). That's correct for the audit log
        // itself, but this map feeds
        // *Corrected-From API fields the client formats as a date
        // (formatTimeInAppTimezone) — passing the string "null" through
        // produces `new Date("null")`, an Invalid Date, which throws
        // RangeError: Invalid time value the moment the client tries to
        // render it (no error boundary existed to catch it), blanking the
        // whole Inputs page. Real incident: Marcelino Besa, Shaima Qasimi,
        // Lester Langaoen's midnight-rollover-closed entries all hit this.
        // There is also no coherent "corrected from X" to show when X was
        // never a real timestamp in the first place — genuinely excluding
        // the entry from this map (not just null-ing the value) is the
        // correct fix, not a workaround: it stops the (accurate) "was this
        // boundary set by a correction rather than a real tap" question
        // from being answered with a nonsensical former-value string.
        if (c.old_value === "null") continue;
        correctedFromMap.set(`${c.time_entry_id}:${c.field_name}`, c.old_value);
      }
    }

    const segments: RunSegment[] = entryRows.map((r) => ({
      id: r.id,
      entry_type: r.entry_type,
      activity_id: r.activity_id,
      started_at: r.started_at,
      ended_at: r.ended_at,
      greenhouse_row_id: r.greenhouse_row_id,
      carrier_id: r.carrier_id,
      density_type: r.density_type,
      density_count_per_row: r.density_count_per_row,
      rollover_of_entry_id: r.rollover_of_entry_id,
    }));
    const { runs, breaks } = groupIntoActivityRuns(segments);

    const activityMeta = new Map<
      string,
      {
        name: string;
        normalSpeed: string | null;
        speedUnit: string | null;
        densitySource: "plants" | "stems" | null;
        minimumDurationMinutes: number;
      }
    >();
    const rowMeta = new Map<string, { rowNumber: number; phaseName: string }>();
    const carrierMeta = new Map<string, string>();
    // Keyed by the individual time_entries row id (not a grouped run id) —
    // a run's own `id` is its last underlying segment's id (see
    // activityRuns.ts), which is exactly what's looked up below, so this
    // needs no involvement from the grouping logic itself.
    const autoClosedMeta = new Map<string, boolean>();
    // Breaks a cut-off closed (at midnight, or the end-of-day backstop) that
    // no one has reviewed yet — see breakNeedsReview.
    const breakNeedsReviewIds = new Set<string>();
    // Same per-segment-id keying and the same accepted limitation as
    // autoClosedMeta above: a multi-segment run only ever surfaces this for
    // its *last* segment (the one run.id resolves to) — the only segment a
    // Finish Work tap could ever have closed anyway, since only the
    // currently-open entry is ever eligible for work-end rounding.
    const endedAtOriginalMeta = new Map<string, string>();
    // Mirror of endedAtOriginalMeta above, for a run's FIRST segment
    // instead of its last — needed now that PATCH .../activity-runs/:id/
    // correction lets an administrator correct a run's start time too, so
    // the Inputs UI needs the same "Rounded"/"Corrected" evidence for the
    // start column that End Time already had. Looked up via
    // run.segmentIds[0], never run.id (the LAST segment).
    const startedAtOriginalMeta = new Map<string, string>();
    // Same per-segment-id keying and the same accepted limitation as
    // autoClosedMeta above: a multi-segment run only ever surfaces this for
    // its *last* segment (the one run.id resolves to). A break is always a
    // single segment (groupIntoActivityRuns never merges breaks), so this
    // ambiguity never applies there.
    const manualEntryMeta = new Map<
      string,
      { createdByEmployeeId: string; createdByName: string; creationReason: string }
    >();
    // Unclassified/legacy breaks (is_paid null, recorded before this column
    // existed) are bucketed as unpaid — a break must be explicitly marked
    // paid to count as paid, nothing is inferred from duration or time.
    const breakMeta = new Map<
      string,
      {
        name: string | null;
        isPaid: boolean | null;
        source: "manual" | "auto";
        breakProfileItemId: string | null;
        // The employee's original Start/End Break tap timestamps, only
        // present when break rounding (or a fixed-item schedule match)
        // actually applied to this break (see 037_break_rounding.sql and
        // mobileTime.ts's break/start and break/end routes) — same "only
        // shown when it differs from the effective value" convention as
        // workStartOriginalTime/endedAtOriginalTime below.
        startedAtOriginal: string | null;
        endedAtOriginal: string | null;
      }
    >();
    for (const r of entryRows) {
      autoClosedMeta.set(r.id, r.auto_closed_at !== null);
      if (r.entry_type === "break" && breakNeedsReview(new Date(r.started_at), r.ended_at ? new Date(r.ended_at) : null, r.auto_closed_at, r.break_reviewed)) {
        breakNeedsReviewIds.add(r.id);
      }
      if (r.actual_ended_at) {
        endedAtOriginalMeta.set(r.id, r.actual_ended_at);
      }
      if (r.actual_started_at) {
        startedAtOriginalMeta.set(r.id, r.actual_started_at);
      }
      if (r.created_by_employee_id) {
        manualEntryMeta.set(r.id, {
          createdByEmployeeId: r.created_by_employee_id,
          createdByName: `${r.created_by_first_name} ${r.created_by_last_name}`,
          creationReason: r.creation_reason,
        });
      }
      if (r.activity_id && !activityMeta.has(r.activity_id)) {
        activityMeta.set(r.activity_id, {
          name: r.activity_name,
          normalSpeed: r.normal_speed,
          speedUnit: r.speed_unit,
          densitySource: r.density_source,
          minimumDurationMinutes: r.minimum_duration_minutes ?? 0,
        });
      }
      if (r.greenhouse_row_id && !rowMeta.has(r.greenhouse_row_id)) {
        rowMeta.set(r.greenhouse_row_id, { rowNumber: r.row_number, phaseName: r.row_phase_name });
      }
      if (r.carrier_id && !carrierMeta.has(r.carrier_id)) {
        carrierMeta.set(r.carrier_id, r.carrier_name);
      }
      if (r.entry_type === "break") {
        breakMeta.set(r.id, {
          name: r.break_item_name ?? null,
          isPaid: r.is_paid,
          source: r.source,
          breakProfileItemId: r.break_profile_item_id,
          startedAtOriginal: r.actual_started_at ?? null,
          endedAtOriginal: r.actual_ended_at ?? null,
        });
      }
    }

    // Density-based speed (see 025_activity_density_speed.sql /
    // 026_row_completions.sql). A run's row quantity only ever counts
    // toward speed in one of two ways:
    //
    //  1. Its segments already belong to a confirmed row_completions record
    //     — the completion's own frozen quantity_per_row counts exactly
    //     once, and its duration is the sum of *every* linked segment
    //     across every day/employee it spans, not just today's. The same
    //     resulting speed is shown on every run belonging to that
    //     completion, on every day it touches.
    //  2. It's the *only* not-yet-completed run anywhere for that row+type
    //     (checked via getUnresolvedRunsForRows) — unambiguous, so it
    //     auto-counts exactly like the original (pre-row-completions)
    //     behavior, no admin action required.
    //
    // Anything else — 2+ not-yet-completed runs sharing a row+type — is
    // "unresolved": excluded from both sides of the ratio (never counted as
    // zero-quantity time) until an admin combines them via
    // POST /api/row-completions, since blindly counting every visit would
    // inflate quantity the moment a row is revisited (the bug this
    // migration fixes). This never affects non-density activities or
    // density-eligible runs whose row simply has no matching density at
    // all (those stay blank exactly as before, unrelated to ambiguity).
    const densityEligibleRuns = runs.filter((r) => r.densityCountPerRow != null);
    const runById = new Map(runs.map((r) => [r.id, r]));

    const allSegmentIds = densityEligibleRuns.flatMap((r) => r.segmentIds);
    const segmentCompletionMap = new Map<string, string>();
    if (allSegmentIds.length > 0) {
      const { rows: segRows } = await pool.query(
        `select time_entry_id, row_completion_id from row_completion_segments where time_entry_id = any($1::uuid[])`,
        [allSegmentIds]
      );
      for (const s of segRows) segmentCompletionMap.set(s.time_entry_id, s.row_completion_id);
    }

    const runCompletionId = new Map<string, string>();
    const completionIdsNeeded = new Set<string>();
    for (const r of densityEligibleRuns) {
      const completionId = r.segmentIds.map((id) => segmentCompletionMap.get(id)).find((id) => id !== undefined);
      if (completionId) {
        runCompletionId.set(r.id, completionId);
        completionIdsNeeded.add(completionId);
      }
    }

    // A run linked via splitByDensityChangeFromRunId (activityRuns.ts) is
    // the SAME physical visit as its immediately preceding run, just frozen
    // under a different density_type — never an independent row+type
    // occurrence. Walk back to the visit's true origin so quantity/duration
    // attribution (and ambiguity checking) uses that ONE original frozen
    // type, never awarding one physical row's completion to two different
    // density types. Stops at a completion-linked run — a confirmed
    // row_completions record is always authoritative on its own, never
    // silently folded into another chain.
    function visitRoot(run: (typeof runs)[number]): (typeof runs)[number] {
      let cur = run;
      const seen = new Set<string>();
      while (cur.splitByDensityChangeFromRunId && !seen.has(cur.id)) {
        seen.add(cur.id);
        const prior = runById.get(cur.splitByDensityChangeFromRunId);
        if (!prior || prior.densityCountPerRow == null || runCompletionId.has(prior.id)) break;
        cur = prior;
      }
      return cur;
    }

    const visitRootByRunId = new Map<string, string>();
    const chainDurationByRootId = new Map<string, number>();
    for (const r of densityEligibleRuns) {
      if (runCompletionId.has(r.id)) continue;
      const root = visitRoot(r);
      visitRootByRunId.set(r.id, root.id);
      chainDurationByRootId.set(root.id, (chainDurationByRootId.get(root.id) ?? 0) + r.durationSeconds);
    }

    // unresolvedPairs only needs runCompletionId (already known above), so
    // it's built up front rather than after completionTotals — nothing
    // below it depends on completionTotals at all (see the Promise.all
    // just below: the two queries this section needs are independent of
    // each other, both only depending on runCompletionId/densityEligibleRuns
    // computed above, never on one another's result). Keyed by each run's
    // VISIT ROOT, not the run's own row/type — a later segment of a
    // density-type-split visit must never contribute its own (spurious)
    // key here, or it would be checked for ambiguity under the wrong type.
    // Also keyed by activityId — two different activities sharing a row and
    // density type are independent ambiguity groups, never checked or
    // combined together (see rowCompletionCandidates.ts / 045_row_completion_
    // activity_id.sql).
    const unresolvedPairs = new Map<
      string,
      { greenhouseRowId: string; activityId: string; densityType: "plants" | "stems" }
    >();
    for (const r of densityEligibleRuns) {
      if (runCompletionId.has(r.id)) continue;
      const root = runById.get(visitRootByRunId.get(r.id)!)!;
      const key = `${root.greenhouseRowId}:${root.activityId}:${root.densityType}`;
      if (!unresolvedPairs.has(key)) {
        unresolvedPairs.set(key, {
          greenhouseRowId: root.greenhouseRowId!,
          activityId: root.activityId,
          densityType: root.densityType as "plants" | "stems",
        });
      }
    }

    // Proven independent (see comment above) — run concurrently rather than
    // one after the other. The ambiguity check itself is one single batched
    // getUnresolvedRunsForRows call for every unresolved pair at once (not
    // one getUnresolvedRunsForRow call per pair) — see that function's own
    // comment for the N+1 this fixes: on a real busy day (14 unresolved
    // row+activity+density pairs, one employee), the old per-pair loop
    // redundantly re-fetched that SAME employee's whole day 14 times over,
    // and GET /daily took ~5.6s; batched, it's one round trip regardless of
    // how many pairs this day has.
    const [completionTotals, candidatesByKey] = await Promise.all([
      (async () => {
        const map = new Map<string, { quantity: number; durationSeconds: number; segmentCount: number }>();
        if (completionIdsNeeded.size > 0) {
          // te.deleted_at is null matters: without it, a segment an admin
          // later soft-deletes (activity-run correction/deletion) keeps
          // being counted in this completion's speed/duration display
          // forever — see reportQueries.ts's identical filter on its own
          // completion query.
          const { rows: compRows } = await pool.query(
            `select rc.id, rc.quantity_per_row, count(*) as segment_count,
                    sum(extract(epoch from (te.ended_at - te.started_at))) as total_duration_seconds
             from row_completions rc
             join row_completion_segments rcs on rcs.row_completion_id = rc.id
             join time_entries te on te.id = rcs.time_entry_id
             where rc.id = any($1::uuid[]) and te.deleted_at is null
             group by rc.id, rc.quantity_per_row`,
            [[...completionIdsNeeded]]
          );
          for (const c of compRows) {
            map.set(c.id, {
              quantity: Number(c.quantity_per_row),
              durationSeconds: Number(c.total_duration_seconds),
              segmentCount: Number(c.segment_count),
            });
          }
        }
        return map;
      })(),
      getUnresolvedRunsForRows(
        [...unresolvedPairs.values()].map((pair) => ({
          greenhouseRowId: pair.greenhouseRowId,
          activityId: pair.activityId,
          densityType: pair.densityType,
        })),
        { relevantFrom: date }
      ),
    ]);

    const speedByCompletionId = new Map<string, number | null>();
    for (const [id, totals] of completionTotals) {
      speedByCompletionId.set(
        id,
        aggregateDensitySpeed([{ quantityPerRow: totals.quantity, durationSeconds: totals.durationSeconds }])
      );
    }

    // Row-work cycles (rowCompletionCandidates.ts, cut at the Row review
    // window setting): the same row+activity+densityType is no longer one
    // lifetime ambiguity group — a visit from months ago and one from this week are unrelated
    // passes over the row and must never be checked against each other.
    // Ambiguity ("Needs review") and speed exclusion are decided per CYCLE,
    // never per key alone. candidateBySegmentId maps every returned
    // candidate's own segments back to itself so a run computed locally in
    // THIS file (via visitRoot below) can find its matching candidate —
    // and therefore its cycleIndex — even after getUnresolvedRunsForRows
    // has merged it across a midnight rollover or a density-type split
    // into another day's candidate object; a run's OWN first segment is
    // always present somewhere in its candidate's combined segmentIds
    // regardless of which day/chain member produced it.
    const candidateBySegmentId = new Map<string, CandidateRun>();
    for (const list of candidatesByKey.values()) {
      for (const candidate of list) {
        for (const segId of candidate.segmentIds) candidateBySegmentId.set(segId, candidate);
      }
    }
    const ambiguousCycleKeys = new Set<string>();
    for (const [key, list] of candidatesByKey) {
      const countByCycle = new Map<number, number>();
      for (const candidate of list) {
        countByCycle.set(candidate.cycleIndex, (countByCycle.get(candidate.cycleIndex) ?? 0) + 1);
      }
      for (const [cycleIndex, count] of countByCycle) {
        if (count > 1) ambiguousCycleKeys.add(`${key}:${cycleIndex}`);
      }
    }
    // Falls back to the plain key (no cycle suffix) — never a real entry in
    // ambiguousCycleKeys (its keys are always "key:cycleIndex") — for the
    // rare case a root's own segment isn't found in any candidate at all
    // (e.g. it was resolved by a completion between the two independent
    // queries above); safe by construction, never treated as ambiguous.
    function cycleKeyFor(root: (typeof runs)[number]): string {
      const key = `${root.greenhouseRowId}:${root.activityId}:${root.densityType}`;
      const candidate = candidateBySegmentId.get(root.segmentIds[0]);
      return candidate ? `${key}:${candidate.cycleIndex}` : key;
    }

    // Rule 2 (see comment above densityEligibleRuns): a not-yet-completed
    // run that's the sole candidate for its row+type auto-counts using ITS
    // OWN quantity/duration — never pooled with any other run, even other
    // runs on the same activity. Two different physical rows finishing in
    // different amounts of time must show two different speeds; the
    // ratio-of-sums rule (sum quantities, sum durations, divide once) only
    // applies *within* a single run's own segments (already handled by
    // groupIntoActivityRuns merging same-row-same-density-type segments into
    // one run — see activityRuns.ts), *within* one density-type-split
    // visit's whole chain (visitRoot above), or within a single
    // row_completions record's linked segments (the completionId branch
    // below) — never across multiple distinct runs/rows/visits. Keyed by
    // each run's visit root — every member of a split chain shares the same
    // ambiguity verdict as its root, so a "Needs review" badge (or its
    // absence) is always consistent across the whole visit.
    const isUnresolvedByRunId = new Map<string, boolean>();
    for (const r of densityEligibleRuns) {
      if (runCompletionId.has(r.id)) continue;
      const root = runById.get(visitRootByRunId.get(r.id)!)!;
      if (ambiguousCycleKeys.has(cycleKeyFor(root))) {
        isUnresolvedByRunId.set(r.id, true);
      }
    }

    // One combined speed per visit root — its OWN quantity_per_row (a
    // physical row's density is counted exactly once, never once per
    // density-type-split segment) divided by the chain's SUMMED duration
    // across every segment that visit touched. A standalone run (no split
    // chain) is trivially its own root with a "chain" of just itself, so
    // this is also the single source of per-run speed math below — no
    // separate standalone-case calculation needed.
    // A root whose OWN first segment is a midnight-rollover continuation
    // (see activityRuns.ts) began on an earlier calendar day this query
    // never fetched — chainDurationByRootId above only has TODAY's slice of
    // what may be a longer visit. getUnresolvedRunsForRows (ambiguousCycleKeys,
    // above) already correctly treats the whole cross-day chain as one
    // candidate; this fills in the matching missing duration so the speed
    // shown here divides the row's full frozen quantity by the visit's FULL
    // elapsed time, not just today's partial slice, which would otherwise
    // silently overstate speed for any row whose visit happened to span a
    // midnight.
    for (const rootId of chainDurationByRootId.keys()) {
      const root = runById.get(rootId)!;
      if (!root.rolloverContinuationFromEntryId) continue;
      const priorSeconds = await getRolloverPriorDurationSeconds(root.rolloverContinuationFromEntryId);
      chainDurationByRootId.set(rootId, chainDurationByRootId.get(rootId)! + priorSeconds);
    }

    // One speed per physical row VISIT, not per display run. Display runs
    // split whenever the carrier changes, but a row visit doesn't (see
    // rowCompletionCandidates.ts): every root that belongs to the same
    // candidate is one visit, so its row's stems count once over the
    // visit's combined duration — the same quantity/duration Reports,
    // Dashboard, mobile Stats and Productive TV attribute for it. A root
    // that is alone in its visit (no carrier change) computes exactly as
    // before. Quantity comes from the visit's earliest root, matching the
    // candidate's own segmentIds[0] that Reports reads.
    const visitKeyByRootId = new Map<string, string>();
    const visitDurationByKey = new Map<string, number>();
    const visitFirstRootByKey = new Map<string, (typeof runs)[number]>();
    for (const [rootId, durationSeconds] of chainDurationByRootId) {
      const root = runById.get(rootId)!;
      const visitKey = candidateBySegmentId.get(root.segmentIds[0])?.runId ?? rootId;
      visitKeyByRootId.set(rootId, visitKey);
      visitDurationByKey.set(visitKey, (visitDurationByKey.get(visitKey) ?? 0) + durationSeconds);
      const first = visitFirstRootByKey.get(visitKey);
      if (!first || root.startedAt < first.startedAt) visitFirstRootByKey.set(visitKey, root);
    }

    const speedByRootId = new Map<string, number | null>();
    for (const rootId of chainDurationByRootId.keys()) {
      const root = runById.get(rootId)!;
      if (ambiguousCycleKeys.has(cycleKeyFor(root))) continue;
      const visitKey = visitKeyByRootId.get(rootId)!;
      speedByRootId.set(
        rootId,
        aggregateDensitySpeed([
          { quantityPerRow: visitFirstRootByKey.get(visitKey)!.densityCountPerRow!, durationSeconds: visitDurationByKey.get(visitKey)! },
        ])
      );
    }

    const canEditRole = EDIT_ROLES.includes(req.employee!.securityRole);
    const workStart = entryRows.find((r) => r.entry_type === "work");

    // The authoritative workday total — see workdayTotals.ts's own header
    // for the full reasoning (the Reynaldo Dela Cruz Aug 17 bug: a ~68s
    // transition gap between two activities, no break recorded across it,
    // was silently excluded from Worked under the old "sum of work-entry
    // durations" formula). Built directly from entryRows (every non-deleted
    // entry this day, work AND break) rather than from `runs`/`breaks`
    // above — those are already grouped into activity runs, which is the
    // wrong grain for a whole-day span calculation and would need
    // unpacking back into raw boundaries anyway.
    const workdayEntries: WorkdayBoundaryEntry[] = entryRows.map((r) => ({
      entryType: r.entry_type,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      isPaid: r.is_paid,
    }));
    const workdayTotals = computeWorkdayTotals(workdayEntries, new Date(), await loadWorkdayTotalsOptions());
    const totalWorkedSeconds = Math.round(workdayTotals.workedSeconds);
    const totalBreakSeconds = Math.round(workdayTotals.breakSeconds);
    const totalPaidBreakSeconds = Math.round(workdayTotals.paidBreakSeconds);
    const totalUnpaidBreakSeconds = Math.round(workdayTotals.unpaidBreakSeconds);

    const photoUrl = await photoUrlPromise;
    console.log(`[timing] daily total (before res.json): ${Date.now() - __t0}ms`);

    res.json({
      employee: {
        id: employee.id,
        firstName: employee.first_name,
        lastName: employee.last_name,
        photoUrl,
      },
      date,
      workStartTime: workStart ? workStart.started_at : null,
      // The day's finish — the latest ended_at across every entry (work or
      // break — the day can end mid-break) this date, or null while
      // anything that day is still open. Already computed by
      // computeWorkdayTotals below for the "Worked" total; exposed here too
      // (rather than making the client re-derive it from runs/breaks) so
      // Add Break's "Add All Applicable Breaks" can determine the
      // employee's full work window without a second calculation.
      workEndTime: workdayTotals.workEndTime,
      // The employee's original button-press timestamp, only present when
      // work-start rounding actually applied to this entry (see
      // server/src/lib/workStartRounding.ts and mobileTime.ts's POST
      // /time-entries/work) — null for every entry recorded before this
      // feature existed, for any entry rounding was never enabled for, and
      // for an exact-boundary tap that rounding left unchanged... except
      // that last case still gets actual_started_at set (equal to
      // workStartTime) so "rounding was active for this entry" stays a
      // simple non-null check independent of whether it happened to change
      // anything. The desktop Inputs UI only actually surfaces this when it
      // differs from workStartTime (see WorkdayDetailsCard).
      workStartOriginalTime: workStart?.actual_started_at ?? null,
      // Present when the work-start entry's own started_at was set by an
      // administrator/system correction (PATCH .../work-start, or the
      // automatic backward-extension after deleting a preceding bad entry)
      // rather than a genuine phone tap — see correctedFromMap's own
      // comment above. Mutually exclusive with workStartOriginalTime in
      // practice: a correction always nulls actual_started_at when it
      // overwrites this field, so at most one of the two is ever non-null
      // for the same entry.
      workStartCorrectedFrom: workStart ? correctedFromMap.get(`${workStart.id}:started_at`) ?? null : null,
      // Direct from the work-start row itself, not derived through the
      // runs array — a work-start that happens to be the first segment of
      // a multi-segment run wouldn't reliably surface here otherwise (see
      // manualEntryMeta's own "keyed by last segment" comment above).
      workStartManualEntry:
        workStart?.created_by_employee_id
          ? {
              createdByEmployeeId: workStart.created_by_employee_id,
              createdByName: `${workStart.created_by_first_name} ${workStart.created_by_last_name}`,
              creationReason: workStart.creation_reason,
            }
          : null,
      runs: runs.map((r) => {
        const meta = activityMeta.get(r.activityId);
        const row = r.greenhouseRowId ? rowMeta.get(r.greenhouseRowId) : undefined;
        const carrierName = r.carrierId ? carrierMeta.get(r.carrierId) : undefined;

        const completionId = runCompletionId.get(r.id);
        const isUnresolved = isUnresolvedByRunId.get(r.id) ?? false;
        let calculatedSpeed: number | null = null;
        let rowCompletion: { id: string; quantityPerRow: number; segmentCount: number } | null = null;
        const rootRunId = visitRootByRunId.get(r.id);
        const rootRun = rootRunId ? runById.get(rootRunId) : undefined;
        if (completionId) {
          const totals = completionTotals.get(completionId);
          calculatedSpeed = speedByCompletionId.get(completionId) ?? null;
          if (totals) {
            rowCompletion = { id: completionId, quantityPerRow: totals.quantity, segmentCount: totals.segmentCount };
          }
        } else if (meta?.densitySource && !isUnresolved && r.densityCountPerRow != null && rootRunId) {
          // This run's visit root's combined quantity/duration — see the
          // comment above isUnresolvedByRunId/speedByRootId for why this
          // must never pool across independent runs/rows, but MUST combine
          // every segment of one density-type-split visit into a single
          // number (never award that row's density independently to each
          // side of the split).
          calculatedSpeed = speedByRootId.get(rootRunId) ?? null;
        }
        // Unit follows the run's VISIT ROOT's frozen densityType — not this
        // run's own (which, for a later segment of a density-type-split
        // visit, is the spurious post-config-change type being corrected
        // away from here), and not the activity's current speedUnit, which
        // can independently disagree once an admin edits the activity's
        // density_source/speed_unit after this run was recorded (same
        // divergence documented above for densityType vs.
        // activityDensitySource). normalSpeedPerHour above is intentionally
        // different: it's a static current-config target, not a historical
        // measurement, so it keeps using meta.speedUnit as-is.
        const effectiveDensityType = rootRun?.densityType ?? r.densityType;
        const calculatedSpeedUnit =
          effectiveDensityType === "plants" ? "plants/hour" : effectiveDensityType === "stems" ? "stems/hour" : meta?.speedUnit ?? null;

        return {
          id: r.id,
          activityId: r.activityId,
          // pg returns numeric columns as strings — cast explicitly, same
          // as server/src/routes/activities.ts.
          activityName: meta?.name ?? "Unknown activity",
          normalSpeedPerHour:
            meta?.normalSpeed != null ? { value: Number(meta.normalSpeed), unit: meta.speedUnit } : null,
          activityDensitySource: meta?.densitySource ?? null,
          // The run's OWN frozen density type (from time_entries.density_type,
          // set once when the entry was opened) — deliberately distinct from
          // activityDensitySource above, which is the activity's CURRENT,
          // live density_source. isUnresolvedRowCompletion is computed from
          // THIS frozen value (see unresolvedPairs/ambiguousCycleKeys above),
          // so any caller that needs to re-query the same ambiguity (e.g.
          // opening the review modal) must use densityType here, never
          // activityDensitySource — if an activity's density_source is ever
          // edited after a run was recorded, the two can genuinely disagree,
          // and querying with the wrong one silently finds zero candidates
          // for a row the badge just said was ambiguous.
          densityType: r.densityType,
          calculatedSpeedPerHour:
            calculatedSpeed != null ? { value: calculatedSpeed, unit: calculatedSpeedUnit } : null,
          isUnresolvedRowCompletion: isUnresolved,
          rowCompletion,
          segmentIds: r.segmentIds,
          durationSeconds: Math.round(r.durationSeconds),
          // The activity's CURRENT configured minimum (read fresh on every
          // load, so an Administrator's change applies on the next refresh)
          // and whether this displayed run fell short of it. Visual review
          // guidance for Inputs only — nothing else (paid time, speeds,
          // reports, row completion, Productive TV) reads it. Judged per
          // displayed run, never pooled with a neighbouring run on the same
          // row (a carrier change is already its own run — see
          // activityRuns.ts), against the UNROUNDED worked seconds (break
          // interruptions excluded, the same "elapsed" the phone's own
          // MINIMUM_DURATION_NOT_REACHED check uses), so 2:59.6 is still
          // short of 3:00 even though durationSeconds above rounds it up.
          // An open run is never flagged — it can still reach the minimum.
          minimumDurationMinutes: meta?.minimumDurationMinutes ?? 0,
          isBelowMinimumDuration:
            !r.isOpen &&
            (meta?.minimumDurationMinutes ?? 0) > 0 &&
            r.durationSeconds < (meta?.minimumDurationMinutes ?? 0) * 60,
          startedAt: r.startedAt,
          currentSegmentStartedAt: r.currentSegmentStartedAt,
          endedAt: r.endedAt,
          // Mirror of endedAtOriginalTime/endedAtCorrectedFrom below, for
          // this run's FIRST segment (segmentIds[0]) instead of its last —
          // see startedAtOriginalMeta's own comment above.
          startedAtOriginalTime: startedAtOriginalMeta.get(r.segmentIds[0]) ?? null,
          startedAtCorrectedFrom: correctedFromMap.get(`${r.segmentIds[0]}:started_at`) ?? null,
          // The employee's original Finish Work button-press timestamp,
          // only present when work-end rounding actually applied to this
          // run's last segment (see workStartRounding.ts's roundWorkEnd
          // and mobileTime.ts's POST /time-entries/end-day) — null for
          // every run not closed by a genuine Finish Work tap (an activity
          // change, a break starting, or a manual Inputs correction all
          // close a segment without ever touching actual_ended_at) and for
          // any Finish Work tap where rounding was disabled. Same "still
          // set even on an exact-boundary tap that rounding left
          // unchanged" convention as workStartOriginalTime — the desktop
          // Inputs UI only surfaces this when it differs from endedAt (see
          // ActivityLogsCard).
          endedAtOriginalTime: endedAtOriginalMeta.get(r.id) ?? null,
          // Present when this run's own end time (a run's id is always its
          // *last* segment's id — see the comment on autoClosed below) was
          // set by an administrator/system correction rather than a
          // genuine Finish Work tap — see correctedFromMap's own comment
          // above. Mutually exclusive with endedAtOriginalTime: a
          // correction always nulls actual_ended_at when it overwrites
          // this field.
          endedAtCorrectedFrom: correctedFromMap.get(`${r.id}:ended_at`) ?? null,
          isOpen: r.isOpen,
          canEdit: canEditRole && !r.isOpen,
          row: row ? { id: r.greenhouseRowId, label: `${row.phaseName} · Row ${row.rowNumber}` } : null,
          carrier: carrierName ? { id: r.carrierId, name: carrierName } : null,
          // A run's own id is its last segment's id — exactly the row
          // whose end time is displayed/editable here, so this is a
          // direct lookup, not something groupIntoActivityRuns needs to
          // carry through itself.
          autoClosed: autoClosedMeta.get(r.id) ?? false,
          // Non-null only for a run whose *last* segment was created via
          // Add work start/Add activity (see manualEntryMeta's own comment
          // for why only the last segment of a multi-segment run can ever
          // carry this).
          manualEntry: manualEntryMeta.get(r.id) ?? null,
        };
      }),
      breaks: breaks.map((b) => {
        const meta = breakMeta.get(b.id);
        return {
          id: b.id,
          startedAt: b.startedAt,
          endedAt: b.endedAt,
          // The employee's original Start Break / End Break button-press
          // timestamps, only present when break rounding or a fixed-item
          // schedule match actually applied (see breakMeta above) — the
          // desktop Inputs UI only surfaces these when they differ from
          // startedAt/endedAt (see WorkdayDetailsCard).
          startedAtOriginalTime: meta?.startedAtOriginal ?? null,
          endedAtOriginalTime: meta?.endedAtOriginal ?? null,
          // Present when this boundary was set by an administrator/system
          // correction rather than a genuine phone tap — see
          // correctedFromMap's own comment above. A break is always a
          // single segment, so b.id is unambiguous for both fields (unlike
          // a run, which needs its first vs. last segment). Mutually
          // exclusive with the OriginalTime fields above for the same
          // reason as workStartCorrectedFrom.
          startedAtCorrectedFrom: correctedFromMap.get(`${b.id}:started_at`) ?? null,
          endedAtCorrectedFrom: correctedFromMap.get(`${b.id}:ended_at`) ?? null,
          durationSeconds: b.endedAt ? Math.round((b.endedAt.getTime() - b.startedAt.getTime()) / 1000) : 0,
          name: meta?.name ?? null,
          isPaid: meta?.isPaid ?? null,
          source: meta?.source ?? "manual",
          breakProfileItemId: meta?.breakProfileItemId ?? null,
          autoClosed: autoClosedMeta.get(b.id) ?? false,
          // Closed by a cut-off and not reviewed yet: productivity keeps the
          // overlapping work until an Inputs user corrects or confirms it
          // (PATCH /breaks/:id with a reason).
          needsReview: breakNeedsReviewIds.has(b.id),
          // A break is always a single segment, so unlike a run's
          // manualEntry above, this is never ambiguous.
          manualEntry: manualEntryMeta.get(b.id) ?? null,
          // Same rule as an activity run: role-gated, and only once it's
          // closed — an open break can't be edited or deleted from here.
          canEdit: canEditRole && b.endedAt !== null,
        };
      }),
      totals: {
        workedSeconds: totalWorkedSeconds,
        breakSeconds: totalBreakSeconds,
        paidBreakSeconds: totalPaidBreakSeconds,
        unpaidBreakSeconds: totalUnpaidBreakSeconds,
      },
      canEdit: canEditRole,
    });
  })
);

// Creates a brand-new work-start entry for a day that doesn't have one yet
// — distinct from PATCH /work-start below, which only ever corrects the
// time of an *existing* one. Requires an activity (and its questions, row,
// carrier — identical rules to a mobile work start, see
// activitySelection.ts) even though the modal is framed as "just" a
// start time: every work-type time_entries row needs one
// (chk_time_entries_activity_matches_type), and every other place in this
// app that reasons about "what did the employee do" — activity grouping,
// speed, reports — depends on it being real. The created entry is always
// open (no end time): this is a backfilled "the employee has been working
// since this time," the same shape a phone tap produces, just entered by
// an administrator instead. Work-start rounding (see workStartRounding.ts)
// deliberately never applies here — the administrator's entered time is
// the exact time recorded, matching every other manual Inputs correction.
router.post(
  "/work-start",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const { employeeId, date, activityId, answers, startTime, reason } = req.body as {
      employeeId?: string;
      date?: string;
      activityId?: string;
      answers?: { questionId?: string; greenhouseRowId?: string; carrierId?: string }[];
      startTime?: string;
      reason?: string;
    };
    if (!employeeId || !UUID_RE.test(employeeId)) {
      return res.status(400).json({ error: "A valid employeeId is required" });
    }
    if (!isValidDate(date)) {
      return res.status(400).json({ error: "A valid date (YYYY-MM-DD) is required" });
    }
    if (!isValidReason(reason)) {
      return res.status(400).json({ error: `A reason of at least ${MIN_REASON_LENGTH} characters is required` });
    }
    if (!startTime || isNaN(Date.parse(startTime))) {
      return res.status(400).json({ error: "A valid startTime is required" });
    }
    const start = new Date(startTime);
    if (calendarDateInAppTimezone(start) !== date) {
      return res.status(422).json({ error: "The work-start time must be on the selected date" });
    }

    const empCheck = await pool.query("select id from employees where id = $1 and is_active = true", [employeeId]);
    if (!empCheck.rows[0]) return res.status(404).json({ error: "Employee not found or inactive" });

    const validation = await validateActivityAndAnswers(pool, activityId ?? "", employeeId, answers);
    if (!validation.ok) return res.status(400).json({ error: validation.error });

    const client = await pool.connect();
    try {
      await client.query("begin");
      await lockEmployeeForManualEntry(client, employeeId);

      // Re-checked here, inside the per-employee lock, not just trusted
      // from whatever GET /daily last showed the admin — "only one work
      // start may exist" must hold even against a concurrent request.
      const { start: dayStart, end: dayEnd } = getDayBoundsUtc(date);
      const existing = await client.query(
        `select id from time_entries
         where employee_id = $1 and entry_type = 'work' and deleted_at is null
           and started_at >= $2 and started_at < $3
         limit 1`,
        [employeeId, dayStart, dayEnd]
      );
      if (existing.rows[0]) {
        await client.query("rollback");
        return res.status(409).json({
          error:
            "A work start already exists for this day. Edit the existing work-start time instead of adding a new one.",
        });
      }

      const conflict = await findOverlappingEntry(client, employeeId, start, null);
      if (conflict) {
        await client.query("rollback");
        return res
          .status(409)
          .json({ error: `This start time conflicts with ${describeConflict(conflict)}. Resolve it first.` });
      }

      const { densityType, densityCountPerRow } = await resolveDensitySnapshot(
        client,
        activityId as string,
        validation.validatedRowId
      );

      await client.query(
        `insert into time_entries
           (employee_id, device_id, entry_type, activity_id, idempotency_key, started_at, source,
            greenhouse_row_id, carrier_id, density_type, density_count_per_row,
            created_by_employee_id, creation_reason)
         values ($1, null, 'work', $2, gen_random_uuid(), $3, 'manual', $4, $5, $6, $7, $8, $9)`,
        [
          employeeId,
          activityId,
          start,
          validation.validatedRowId,
          validation.validatedCarrierId,
          densityType,
          densityCountPerRow,
          req.employee!.id,
          reason.trim(),
        ]
      );

      await client.query("commit");
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }

    res.status(201).json({ ok: true });
  })
);

router.patch(
  "/work-start",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const { employeeId, date, newStartTime } = req.body as {
      employeeId?: string;
      date?: string;
      newStartTime?: string;
    };
    if (!employeeId || !UUID_RE.test(employeeId)) {
      return res.status(400).json({ error: "A valid employeeId is required" });
    }
    if (!isValidDate(date)) {
      return res.status(400).json({ error: "A valid date (YYYY-MM-DD) is required" });
    }
    if (!newStartTime || isNaN(Date.parse(newStartTime))) {
      return res.status(400).json({ error: "A valid newStartTime is required" });
    }
    const newStart = new Date(newStartTime);

    if (calendarDateInAppTimezone(newStart) !== date) {
      return res.status(422).json({ error: "The corrected start time must be on the selected date" });
    }

    const { start, end } = getDayBoundsUtc(date);

    const client = await pool.connect();
    try {
      await client.query("begin");
      // Same per-employee lock as the other Inputs writes and the Auto breaks
      // worker, so a scheduled-break check never acts on a half-made edit.
      await lockEmployeeForManualEntry(client, employeeId);

      // Server-derived, never a client-supplied entry id: "Work start time"
      // means the start of the employee's earliest non-deleted work entry
      // for the selected day, re-found and locked here the same way GET
      // /daily itself would identify it — the request only ever carries
      // employeeId/date/newStartTime.
      const targetRes = await client.query(
        `select id, employee_id, started_at, ended_at from time_entries
         where employee_id = $1 and entry_type = 'work' and deleted_at is null
           and started_at >= $2 and started_at < $3
         order by started_at asc
         limit 1
         for update`,
        [employeeId, start, end]
      );
      const target = targetRes.rows[0];
      if (!target) {
        await client.query("rollback");
        return res.status(404).json({ error: "No work entry found for this employee on this date" });
      }

      const oldStart = new Date(target.started_at);
      if (newStart.getTime() === oldStart.getTime()) {
        // No-op: nothing changed, nothing to validate further or audit.
        await client.query("commit");
        return res.json({ ok: true });
      }

      // Every check below is done in one query, entirely server-side
      // against this row's own live, full microsecond-precision values —
      // never a JS Date round-trip of a previously-fetched column, which
      // node-postgres truncates to millisecond precision (same fix already
      // applied throughout this file's other correction routes; see the
      // extensive comments on the break-correction route above).
      //
      // The overlap check is bounded by the entry's own ORIGINAL
      // started_at, not by its end (with a now()-if-open fallback, as an
      // earlier version of this query did). Moving started_at *later* only
      // shrinks the entry and can never create a new overlap, so the only
      // territory that ever needs checking is [newStart, original
      // started_at) — the sliver being newly claimed when moving earlier.
      // Bounding by end-or-now() instead was a real bug: whenever the
      // target happened to be the currently *open* entry, the bound
      // collapsed to now(), and the query would then match essentially the
      // employee's entire past history (anything with started_at < now())
      // as a false "previous entry." Using the target's own fixed,
      // non-null original start avoids that failure mode entirely, and
      // also naturally excludes the target row itself (an entry's own
      // started_at is never < its own started_at).
      const checkRes = await client.query(
        `select
           (t.ended_at is not null and $2::timestamptz >= t.ended_at) as start_after_end,
           (t.ended_at is null and $2::timestamptz > now()) as future_while_open,
           exists (
             select 1 from time_entries o
             where o.employee_id = t.employee_id and o.deleted_at is null and o.id <> t.id
               and o.started_at < t.started_at
               and (o.ended_at is null or o.ended_at > $2::timestamptz)
           ) as overlaps_previous
         from time_entries t
         where t.id = $1`,
        [target.id, newStart]
      );
      const checks = checkRes.rows[0];

      if (checks.start_after_end) {
        await client.query("rollback");
        return res.status(422).json({ error: "Start time must be before the activity's end time" });
      }
      // The entry is still open (in progress) — pushing its started_at
      // into the future would corrupt it: an in-progress entry whose clock
      // hasn't started yet breaks its own live timer and every duration
      // computed from it. Same protection the break correction route above
      // already applies to a still-open following entry.
      if (checks.future_while_open) {
        await client.query("rollback");
        return res
          .status(422)
          .json({ error: "Start time cannot be in the future while the activity is still in progress" });
      }
      if (checks.overlaps_previous) {
        await client.query("rollback");
        return res.status(409).json({ error: "Corrected start time overlaps a previous entry" });
      }

      // A real correction supersedes any prior automatic/rounded placeholder
      // the same way the end-time correction route above already clears
      // actual_ended_at: if this row's started_at was previously set by a
      // rounded Clock In tap, that original tap time no longer describes
      // anything about the new, administratively-set start time, so a stale
      // "Rounded" badge should no longer show against it.
      await client.query(
        "update time_entries set started_at = $1, actual_started_at = null where id = $2",
        [newStart, target.id]
      );
      await client.query(
        `insert into time_entry_corrections
           (time_entry_id, employee_id, changed_by_employee_id, field_name, old_value, new_value, reason)
         values ($1, $2, $3, 'started_at', $4, $5, $6)`,
        [
          target.id,
          target.employee_id,
          req.employee!.id,
          oldStart.toISOString(),
          newStart.toISOString(),
          AUTO_CORRECTION_REASON,
        ]
      );

      await client.query("commit");
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }

    res.json({ ok: true });
  })
);

interface ActivityCorrectionTrim {
  id: string;
  field: "started_at" | "ended_at";
  oldValue: Date;
  newValue: Date;
}
interface ActivityCorrectionDeletion {
  id: string;
  activityId: string;
  startedAt: Date;
  endedAt: Date;
  reason: string;
}
interface ActivityCorrectionContinuation {
  activityId: string;
  greenhouseRowId: string | null;
  carrierId: string | null;
  densityType: "plants" | "stems" | null;
  densityCountPerRow: number | null;
  deviceId: string | null;
  startedAt: Date;
  endedAt: Date;
  reason: string;
}
interface ActivityCorrectionPlanOk {
  ok: true;
  employeeId: string;
  activityId: string;
  runStartedAt: Date;
  runEndedAt: Date;
  trims: ActivityCorrectionTrim[];
  deletions: ActivityCorrectionDeletion[];
  continuations: ActivityCorrectionContinuation[];
}
type ActivityCorrectionPlanResult = ActivityCorrectionPlanOk | { ok: false; status: number; error: string };

// The general "Activity Time Correction" reconciliation engine — shared by
// PATCH /activity-runs/:id/correction (applies the plan) and POST
// /activity-runs/:id/correction-preview (describes it, then always rolls
// back). One function computing what a correction WOULD do is what
// guarantees the preview an admin sees can never disagree with what Save
// actually does (same reasoning as computeBreakCorrectionPlan below).
//
// The admin's entered [newStart, newEnd) is authoritative for what the
// corrected run's own final range should be. Getting there from whatever
// currently exists in that range means:
//
//   1. Breaks are NEVER moved, trimmed, or deleted — a break inside
//      [newStart, newEnd) instead SPLITS the corrected range around it
//      (the same "protect the break, route work around it" principle
//      planBreakInsertion already applies in the opposite direction, for a
//      newly-inserted break splitting a work entry). An open-ended break
//      inside the range can't be routed around (no known resume point) and
//      blocks outright, same as an open-ended work entry below.
//   2. Each resulting break-free sub-range is then reconciled against every
//      existing WORK entry overlapping it, classified as either:
//        - COMPATIBLE (same activity/row/carrier/density as the run being
//          corrected) — merged into the sub-range's own final coverage.
//          Extends past a sub-range boundary? Trimmed at that boundary
//          (never grown outward — growth only ever happens via a brand new
//          continuation, kept as a separate, clearly-audited row). A gap
//          in coverage the existing compatible entries don't reach is
//          filled by a new continuation entry.
//        - FOREIGN (a different activity/row/carrier/density) — trimmed at
//          whichever boundary the sub-range overlaps, soft-deleted if the
//          sub-range completely covers it, or SPLIT (trimmed short, plus a
//          new continuation for its own remainder) if it completely
//          contains the sub-range. Never silently altered without the
//          preview surfacing exactly this effect first.
//   3. Any of the run's OWN original segments left untouched by every
//      sub-range (shortened away entirely) are soft-deleted outright.
//
// The client only ever knows a displayed run by its LAST underlying
// segment's id (ActivityRun.id — see activityRuns.ts's own comment on
// why). This re-derives the FULL set of segments that run is actually made
// of the same way GET /daily does — regroup the employee's whole day and
// locate the run whose `id` matches — so a correction is always validated
// and applied against the run's TRUE start/end, never just its last
// fragment's own boundary.
//
// Caller must run this inside a transaction, immediately after
// lockEmployeeForManualEntry(client, <the run's own employee_id>). The
// day's rows are read with `for update`, so nothing else can change them
// out from under an in-progress preview or apply.
async function computeActivityRunCorrectionPlan(
  client: PoolClient,
  runId: string,
  newStartTime: string | undefined,
  newEndTime: string | undefined
): Promise<ActivityCorrectionPlanResult> {
  if (newStartTime === undefined && newEndTime === undefined) {
    return { ok: false, status: 400, error: "startTime and/or endTime is required" };
  }
  if (newStartTime !== undefined && (typeof newStartTime !== "string" || isNaN(Date.parse(newStartTime)))) {
    return { ok: false, status: 400, error: "A valid startTime is required" };
  }
  if (newEndTime !== undefined && (typeof newEndTime !== "string" || isNaN(Date.parse(newEndTime)))) {
    return { ok: false, status: 400, error: "A valid endTime is required" };
  }

  const peek = await client.query(
    `select id, employee_id, entry_type, started_at, ended_at, deleted_at from time_entries where id = $1`,
    [runId]
  );
  const peekRow = peek.rows[0];
  if (!peekRow || peekRow.deleted_at) return { ok: false, status: 404, error: "Activity run not found" };
  if (peekRow.entry_type !== "work" || peekRow.ended_at === null) {
    return { ok: false, status: 409, error: "Only a completed work entry can be corrected" };
  }

  const dateStr = calendarDateInAppTimezone(new Date(peekRow.started_at));
  const { start, end } = getDayBoundsUtc(dateStr);
  const dayRows = await client.query(
    `select id, entry_type, activity_id, started_at, ended_at, greenhouse_row_id, carrier_id,
            density_type, density_count_per_row, device_id, is_paid
     from time_entries
     where employee_id = $1 and started_at >= $2 and started_at < $3 and deleted_at is null
     order by started_at asc
     for update`,
    [peekRow.employee_id, start, end]
  );
  const segments: RunSegment[] = dayRows.rows.map((r) => ({
    id: r.id,
    entry_type: r.entry_type,
    activity_id: r.activity_id,
    started_at: r.started_at,
    ended_at: r.ended_at,
    greenhouse_row_id: r.greenhouse_row_id,
    carrier_id: r.carrier_id,
    density_type: r.density_type,
    density_count_per_row: r.density_count_per_row,
    // Not needed here — only rowCompletionCandidates.ts's cross-day
    // visit-root resolution consults this field, and the same-day window
    // above already keeps a midnight-rollover continuation out of reach.
    rollover_of_entry_id: null,
  }));
  const { runs } = groupIntoActivityRuns(segments);
  const run = runs.find((r) => r.id === runId);
  if (!run || run.isOpen) {
    return { ok: false, status: 409, error: "Only a completed work entry can be corrected" };
  }

  const newStart = newStartTime !== undefined ? new Date(newStartTime) : run.startedAt;
  const newEnd = newEndTime !== undefined ? new Date(newEndTime) : (run.endedAt as Date);

  if (newStart.getTime() >= newEnd.getTime()) {
    return { ok: false, status: 422, error: "Start time must be before end time" };
  }
  if (calendarDateInAppTimezone(newStart) !== dateStr || calendarDateInAppTimezone(newEnd) !== dateStr) {
    return { ok: false, status: 422, error: "The corrected times must stay on the same date as the activity" };
  }

  const identity = {
    activityId: run.activityId,
    greenhouseRowId: run.greenhouseRowId,
    carrierId: run.carrierId,
    densityType: run.densityType,
    densityCountPerRow: run.densityCountPerRow,
  };
  const originalSegmentIds = new Set(run.segmentIds);

  const allBreaks = dayRows.rows
    .filter((r) => r.entry_type === "break")
    .map((r) => ({ id: r.id, startedAt: new Date(r.started_at), endedAt: r.ended_at ? new Date(r.ended_at) : null }));
  const allWork = dayRows.rows
    .filter((r) => r.entry_type === "work")
    .map((r) => ({
      id: r.id,
      activityId: r.activity_id as string,
      startedAt: new Date(r.started_at),
      endedAt: r.ended_at ? (new Date(r.ended_at) as Date) : null,
      greenhouseRowId: r.greenhouse_row_id as string | null,
      carrierId: r.carrier_id as string | null,
      densityType: r.density_type as "plants" | "stems" | null,
      densityCountPerRow: r.density_count_per_row as number | null,
      deviceId: r.device_id as string | null,
    }));

  // Breaks-in-range -> the break-free sub-ranges the corrected activity
  // actually gets split into. An in-progress break inside the range has no
  // known resume point to route around — blocks outright.
  const breaksInRange = allBreaks
    .filter((b) => b.startedAt.getTime() < newEnd.getTime() && (b.endedAt === null || b.endedAt.getTime() > newStart.getTime()))
    .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  for (const b of breaksInRange) {
    if (b.endedAt === null) {
      return { ok: false, status: 409, error: "An in-progress break falls inside this range — resolve it first." };
    }
  }
  const subRanges: { start: Date; end: Date }[] = [];
  let cursor = newStart.getTime();
  for (const b of breaksInRange) {
    const bStart = Math.max(b.startedAt.getTime(), newStart.getTime());
    const bEnd = Math.min((b.endedAt as Date).getTime(), newEnd.getTime());
    if (bStart > cursor) subRanges.push({ start: new Date(cursor), end: new Date(bStart) });
    cursor = Math.max(cursor, bEnd);
  }
  if (cursor < newEnd.getTime()) subRanges.push({ start: new Date(cursor), end: newEnd });
  if (subRanges.length === 0) {
    return { ok: false, status: 422, error: "This time range is entirely covered by a break — nothing to correct." };
  }

  const isCompatible = (w: (typeof allWork)[number]) =>
    w.activityId === identity.activityId &&
    w.greenhouseRowId === identity.greenhouseRowId &&
    w.carrierId === identity.carrierId &&
    w.densityType === identity.densityType;

  const trims: ActivityCorrectionTrim[] = [];
  const deletions: ActivityCorrectionDeletion[] = [];
  const continuations: ActivityCorrectionContinuation[] = [];
  const touchedIds = new Set<string>();

  for (const sub of subRanges) {
    const subStartMs = sub.start.getTime();
    const subEndMs = sub.end.getTime();
    const overlapping = allWork.filter(
      (w) => w.startedAt.getTime() < subEndMs && (w.endedAt === null || w.endedAt.getTime() > subStartMs)
    );
    for (const w of overlapping) {
      if (w.endedAt === null) {
        return { ok: false, status: 409, error: "An in-progress activity overlaps this range — resolve it first." };
      }
    }

    const compatible = overlapping.filter(isCompatible).sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
    const foreign = overlapping.filter((w) => !isCompatible(w));

    for (const f of foreign) {
      touchedIds.add(f.id);
      const fStart = f.startedAt.getTime();
      const fEnd = (f.endedAt as Date).getTime();
      const startsBefore = fStart < subStartMs;
      const endsAfter = fEnd > subEndMs;
      if (startsBefore && endsAfter) {
        trims.push({ id: f.id, field: "ended_at", oldValue: f.endedAt as Date, newValue: sub.start });
        continuations.push({
          activityId: f.activityId,
          greenhouseRowId: f.greenhouseRowId,
          carrierId: f.carrierId,
          densityType: f.densityType,
          densityCountPerRow: f.densityCountPerRow,
          deviceId: f.deviceId,
          startedAt: sub.end,
          endedAt: f.endedAt as Date,
          reason: ACTIVITY_CORRECTION_FOREIGN_SPLIT_REASON,
        });
      } else if (startsBefore && !endsAfter) {
        trims.push({ id: f.id, field: "ended_at", oldValue: f.endedAt as Date, newValue: sub.start });
      } else if (!startsBefore && endsAfter) {
        trims.push({ id: f.id, field: "started_at", oldValue: f.startedAt, newValue: sub.end });
      } else {
        deletions.push({
          id: f.id,
          activityId: f.activityId,
          startedAt: f.startedAt,
          endedAt: f.endedAt as Date,
          reason: ACTIVITY_CORRECTION_FOREIGN_COVERED_REASON,
        });
      }
    }

    let coverCursor = subStartMs;
    for (const c of compatible) {
      touchedIds.add(c.id);
      let cStart = c.startedAt.getTime();
      let cEnd = (c.endedAt as Date).getTime();
      if (cStart < subStartMs) {
        trims.push({ id: c.id, field: "started_at", oldValue: c.startedAt, newValue: sub.start });
        cStart = subStartMs;
      }
      if (cEnd > subEndMs) {
        trims.push({ id: c.id, field: "ended_at", oldValue: c.endedAt as Date, newValue: sub.end });
        cEnd = subEndMs;
      }
      if (cStart > coverCursor) {
        continuations.push({
          ...identity,
          deviceId: null,
          startedAt: new Date(coverCursor),
          endedAt: new Date(cStart),
          reason: ACTIVITY_CORRECTION_GAP_FILL_REASON,
        });
      }
      coverCursor = Math.max(coverCursor, cEnd);
    }
    if (coverCursor < subEndMs) {
      continuations.push({
        ...identity,
        deviceId: null,
        startedAt: new Date(coverCursor),
        endedAt: sub.end,
        reason: ACTIVITY_CORRECTION_GAP_FILL_REASON,
      });
    }
  }

  // Any of the run's OWN original segments never found overlapping any
  // sub-range above are now entirely outside the corrected range —
  // shortening from one or both ends leaves them with nothing left to
  // cover, so they're removed outright rather than trimmed to a
  // zero/negative duration.
  for (const id of originalSegmentIds) {
    if (touchedIds.has(id)) continue;
    const seg = allWork.find((w) => w.id === id)!;
    deletions.push({
      id,
      activityId: seg.activityId,
      startedAt: seg.startedAt,
      endedAt: seg.endedAt as Date,
      reason: ACTIVITY_CORRECTION_OUTSIDE_RANGE_REASON,
    });
  }

  return {
    ok: true,
    employeeId: peekRow.employee_id,
    activityId: run.activityId,
    runStartedAt: newStart,
    runEndedAt: newEnd,
    trims,
    deletions,
    continuations,
  };
}

// A deterministic signature of everything a plan would actually DO — used
// to detect "the timeline changed since this was previewed" (required:
// recompute under lock on Save and reject if it no longer matches). Any
// change to the day's relevant entries between preview and Save (another
// admin's edit, a mobile sync, a second concurrent Save already applied)
// changes what computeActivityRunCorrectionPlan recomputes, which changes
// this fingerprint — the Save route rejects on a mismatch rather than
// silently applying a plan that's no longer the one the admin actually saw.
function fingerprintActivityCorrectionPlan(plan: ActivityCorrectionPlanOk): string {
  const trimsSig = [...plan.trims]
    .sort((a, b) => a.id.localeCompare(b.id) || a.field.localeCompare(b.field))
    .map((t) => `${t.id}:${t.field}:${t.oldValue.toISOString()}:${t.newValue.toISOString()}`);
  const deletionsSig = [...plan.deletions]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((d) => `${d.id}:${d.startedAt.toISOString()}:${d.endedAt.toISOString()}`);
  const continuationsSig = [...plan.continuations]
    .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime())
    .map(
      (c) =>
        `${c.activityId}:${c.greenhouseRowId}:${c.carrierId}:${c.densityType}:${c.startedAt.toISOString()}:${c.endedAt.toISOString()}`
    );
  const raw = JSON.stringify({
    runStartedAt: plan.runStartedAt.toISOString(),
    runEndedAt: plan.runEndedAt.toISOString(),
    trimsSig,
    deletionsSig,
    continuationsSig,
  });
  return createHash("sha256").update(raw).digest("hex");
}

// Simulates applying a plan to the day's CURRENT entries (already read
// under `for update` by the caller) purely to report the worked/break-time
// delta a preview shows — never touches the database. Worked time is a
// whole-day SPAN calculation (see workdayTotals.ts), not a sum of
// individual entry durations, so the only correct way to know how a plan
// changes it is to recompute the whole day's totals before and after.
function simulateWorkdayTotalsDelta(
  dayRows: { entry_type: string; started_at: Date; ended_at: Date | null; is_paid: boolean | null }[],
  plan: Pick<ActivityCorrectionPlanOk, "trims" | "deletions" | "continuations">,
  workdayTotalsOptions: WorkdayTotalsOptions
): { workedSecondsDelta: number; breakSecondsDelta: number } {
  const toBoundary = (r: { entry_type: string; started_at: Date; ended_at: Date | null; is_paid: boolean | null }): WorkdayBoundaryEntry => ({
    entryType: r.entry_type as "work" | "break",
    startedAt: r.started_at,
    endedAt: r.ended_at,
    isPaid: r.is_paid,
  });
  const before = computeWorkdayTotals(dayRows.map(toBoundary), new Date(), workdayTotalsOptions);

  const deletedIds = new Set(plan.deletions.map((d) => d.id));
  const afterRows = dayRows
    .filter((r: any) => !deletedIds.has(r.id))
    .map((r: any) => {
      let started = r.started_at;
      let ended = r.ended_at;
      for (const t of plan.trims) {
        if (t.id !== r.id) continue;
        if (t.field === "started_at") started = t.newValue;
        else ended = t.newValue;
      }
      return { entry_type: r.entry_type, started_at: started, ended_at: ended, is_paid: r.is_paid };
    });
  for (const c of plan.continuations) {
    afterRows.push({ entry_type: "work", started_at: c.startedAt, ended_at: c.endedAt, is_paid: null });
  }
  const after = computeWorkdayTotals(afterRows.map(toBoundary), new Date(), workdayTotalsOptions);

  return {
    workedSecondsDelta: Math.round(after.workedSeconds - before.workedSeconds),
    breakSecondsDelta: Math.round(after.breakSeconds - before.breakSeconds),
  };
}

router.patch(
  "/activity-runs/:id/correction",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid activity run id" });
    const { startTime, endTime, fingerprint } = req.body as { startTime?: string; endTime?: string; fingerprint?: string };
    if (!fingerprint || typeof fingerprint !== "string") {
      return res.status(400).json({
        error: "A fingerprint from POST .../correction-preview is required — preview this correction before saving it.",
      });
    }

    const client = await pool.connect();
    try {
      await client.query("begin");

      // The advisory employee lock must be taken before ANY row lock — same
      // ordering every other manual-entry mutation in this file uses — so a
      // concurrent Add Break/Add Activity/break correction/second Save for
      // the same employee can never race past each other's checks. Unlocked
      // peek first, purely to learn which employee to lock.
      const ownerPeek = await client.query(`select employee_id from time_entries where id = $1`, [id]);
      if (!ownerPeek.rows[0]) {
        await client.query("rollback");
        return res.status(404).json({ error: "Activity run not found" });
      }
      await lockEmployeeForManualEntry(client, ownerPeek.rows[0].employee_id);

      // Recomputed fresh, under the advisory lock (and the day's rows
      // locked `for update` inside it) — never trusted from the client, and
      // never the same plan object the preview call built. If anything
      // about the day changed since the admin previewed this (another edit,
      // a double Save racing itself, a mobile sync), the recomputed plan's
      // fingerprint will differ from the one the client is echoing back.
      const plan = await computeActivityRunCorrectionPlan(client, id, startTime, endTime);
      if (!plan.ok) {
        await client.query("rollback");
        return res.status(plan.status).json({ error: plan.error });
      }
      if (fingerprintActivityCorrectionPlan(plan) !== fingerprint) {
        await client.query("rollback");
        return res
          .status(409)
          .json({ error: "This activity's timeline changed since you loaded this correction — please refresh and try again" });
      }

      for (const trim of plan.trims) {
        const actualColumn = trim.field === "started_at" ? "actual_started_at" : "actual_ended_at";
        const autoClosedClause = trim.field === "ended_at" ? ", auto_closed_at = null" : "";
        await client.query(`update time_entries set ${trim.field} = $1, ${actualColumn} = null${autoClosedClause} where id = $2`, [
          trim.newValue,
          trim.id,
        ]);
        await client.query(
          `insert into time_entry_corrections
             (time_entry_id, employee_id, changed_by_employee_id, field_name, old_value, new_value, reason)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [trim.id, plan.employeeId, req.employee!.id, trim.field, trim.oldValue.toISOString(), trim.newValue.toISOString(), AUTO_CORRECTION_REASON]
        );
      }

      for (const del of plan.deletions) {
        await client.query(
          `update time_entries set deleted_at = now(), deleted_by_employee_id = $1, deletion_reason = $2 where id = $3`,
          [req.employee!.id, del.reason, del.id]
        );
        await client.query(
          `insert into time_entry_deletions
             (employee_id, deleted_by_employee_id, deletion_type, affected_time_entry_ids, reason)
           values ($1, $2, 'activity_run', $3, $4)`,
          [plan.employeeId, req.employee!.id, [del.id], del.reason]
        );
      }

      for (const cont of plan.continuations) {
        await client.query(
          `insert into time_entries
             (employee_id, device_id, entry_type, activity_id, idempotency_key, started_at, ended_at, source,
              greenhouse_row_id, carrier_id, density_type, density_count_per_row,
              created_by_employee_id, creation_reason)
           values ($1, $2, 'work', $3, gen_random_uuid(), $4, $5, 'manual', $6, $7, $8, $9, $10, $11)`,
          [
            plan.employeeId,
            cont.deviceId,
            cont.activityId,
            cont.startedAt,
            cont.endedAt,
            cont.greenhouseRowId,
            cont.carrierId,
            cont.densityType,
            cont.densityCountPerRow,
            req.employee!.id,
            cont.reason,
          ]
        );
      }

      await client.query("commit");
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }

    res.json({ ok: true });
  })
);

// "This will set General to 8:45 AM – 6:00 PM. Packing Peppers will
// continue from 1:00 PM to 6:00 PM." — built from the exact same plan the
// real PATCH above would apply, inside a transaction that's ALWAYS rolled
// back (this never writes anything), so the confirmation an admin sees can
// never drift from what Save actually does. Every response includes a
// `fingerprint` the client must echo back to PATCH .../correction — see
// fingerprintActivityCorrectionPlan's own comment.
router.post(
  "/activity-runs/:id/correction-preview",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid activity run id" });
    const { startTime, endTime } = req.body as { startTime?: string; endTime?: string };

    const client = await pool.connect();
    try {
      await client.query("begin");
      const ownerPeek = await client.query(`select employee_id from time_entries where id = $1`, [id]);
      if (!ownerPeek.rows[0]) {
        await client.query("rollback");
        return res.status(404).json({ error: "Activity run not found" });
      }
      await lockEmployeeForManualEntry(client, ownerPeek.rows[0].employee_id);

      const plan = await computeActivityRunCorrectionPlan(client, id, startTime, endTime);
      if (!plan.ok) {
        await client.query("rollback");
        return res.status(plan.status).json({ error: plan.error });
      }

      // Re-read the day's rows (unlocked is fine — still inside the same
      // transaction that's holding the advisory lock, purely to build the
      // human-readable summary and the before/after totals delta) with the
      // extra columns the plan itself doesn't need but the summary does.
      const dateStr = calendarDateInAppTimezone(plan.runStartedAt);
      const { start, end } = getDayBoundsUtc(dateStr);
      const dayRowsRes = await client.query(
        `select id, entry_type, started_at, ended_at, is_paid from time_entries
         where employee_id = $1 and started_at >= $2 and started_at < $3 and deleted_at is null`,
        [plan.employeeId, start, end]
      );
      const { workedSecondsDelta, breakSecondsDelta } = simulateWorkdayTotalsDelta(dayRowsRes.rows, plan, await loadWorkdayTotalsOptions());

      const activityIds = [...new Set([plan.activityId, ...plan.deletions.map((d) => d.activityId), ...plan.continuations.map((c) => c.activityId)])];
      const nameByActivityId = new Map<string, string>();
      if (activityIds.length > 0) {
        const { rows } = await client.query(`select id, name from activities where id = any($1::uuid[])`, [activityIds]);
        for (const r of rows) nameByActivityId.set(r.id, r.name);
      }
      const activityName = nameByActivityId.get(plan.activityId) ?? "this activity";
      const fmt = (d: Date) =>
        new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: APP_TIMEZONE }).format(d);

      const messages: string[] = [`This will set ${activityName} to ${fmt(plan.runStartedAt)} – ${fmt(plan.runEndedAt)}.`];
      // The trims array doesn't carry which activity each trimmed row
      // belongs to (it could be the corrected run's own segment, or a
      // foreign one being boundary-trimmed) — one extra lookup resolves
      // it, purely for message wording.
      const trimEntryIds = plan.trims.map((t) => t.id);
      const trimActivityById = new Map<string, string>();
      if (trimEntryIds.length > 0) {
        const { rows } = await client.query(`select id, activity_id from time_entries where id = any($1::uuid[])`, [trimEntryIds]);
        for (const r of rows) trimActivityById.set(r.id, r.activity_id);
      }
      for (const trim of plan.trims) {
        const trimName = nameByActivityId.get(trimActivityById.get(trim.id) ?? "") ?? activityName;
        const boundaryLabel = trim.field === "started_at" ? "start" : "end";
        messages.push(`${trimName} will be trimmed — ${boundaryLabel} moves to ${fmt(trim.newValue)}.`);
      }
      for (const del of plan.deletions) {
        const delName = nameByActivityId.get(del.activityId) ?? "this activity";
        const reasonLabel = del.reason === ACTIVITY_CORRECTION_FOREIGN_COVERED_REASON ? "fully covered by the corrected activity" : "outside the corrected time range";
        messages.push(`${delName} from ${fmt(del.startedAt)} to ${fmt(del.endedAt)} will be removed — ${reasonLabel}.`);
      }
      for (const cont of plan.continuations) {
        const contName = nameByActivityId.get(cont.activityId) ?? "this activity";
        messages.push(`${contName} will continue from ${fmt(cont.startedAt)} to ${fmt(cont.endedAt)}.`);
      }

      const fingerprint = fingerprintActivityCorrectionPlan(plan);

      await client.query("rollback");
      res.json({
        runStartedAt: plan.runStartedAt.toISOString(),
        runEndedAt: plan.runEndedAt.toISOString(),
        messages,
        workedSecondsDelta,
        breakSecondsDelta,
        fingerprint,
      });
    } catch (err) {
      await client.query("rollback").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  })
);

router.post(
  "/activity-runs/:id/delete",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid activity run id" });

    // No typed reason collected from the caller here — see
    // ACTIVITY_LOG_DELETION_REASON's own comment above.
    const trimmedReason = ACTIVITY_LOG_DELETION_REASON;

    // Unlocked peek: the client only ever knows a run by its last segment's
    // id (ActivityRun.id — see activityRuns.ts), never the full set of
    // underlying time_entries rows a multi-fragment run is made of. Re-derive
    // that set the same way GET /daily does (regroup that employee's whole
    // day), then lock and delete every segment together.
    const peek = await pool.query(
      `select employee_id, entry_type, started_at, ended_at, deleted_at from time_entries where id = $1`,
      [id]
    );
    const peekRow = peek.rows[0];
    if (!peekRow || peekRow.deleted_at) {
      return res.status(404).json({ error: "Activity log not found" });
    }
    if (peekRow.entry_type !== "work") {
      return res.status(409).json({ error: "Only a work activity log can be deleted" });
    }
    if (peekRow.ended_at === null) {
      return res.status(409).json({ error: "An in-progress activity cannot be deleted from this screen" });
    }

    const dateStr = calendarDateInAppTimezone(new Date(peekRow.started_at));
    const { start, end } = getDayBoundsUtc(dateStr);
    const dayRows = await pool.query(
      `select id, entry_type, activity_id, started_at, ended_at, greenhouse_row_id, carrier_id
       from time_entries
       where employee_id = $1 and started_at >= $2 and started_at < $3 and deleted_at is null
       order by started_at asc`,
      [peekRow.employee_id, start, end]
    );
    const segments: RunSegment[] = dayRows.rows.map((r) => ({
      id: r.id,
      entry_type: r.entry_type,
      activity_id: r.activity_id,
      started_at: r.started_at,
      ended_at: r.ended_at,
      greenhouse_row_id: r.greenhouse_row_id,
      carrier_id: r.carrier_id,
      // Not selected above — this endpoint only needs run boundaries/ids to
      // locate and delete the right segments, never density figures.
      density_type: null,
      density_count_per_row: null,
      // Not needed here — only rowCompletionCandidates.ts's cross-day
      // visit-root resolution consults this field.
      rollover_of_entry_id: null,
    }));
    const { runs } = groupIntoActivityRuns(segments);
    const run = runs.find((r) => r.id === id);
    if (!run || run.isOpen) {
      return res.status(409).json({ error: "An in-progress activity cannot be deleted from this screen" });
    }

    // segmentIds is already in started_at-ascending order (groupIntoActivityRuns
    // builds it by iterating entries in that order) — locking in that same
    // order keeps this consistent with every other place in this file that
    // might lock more than one time_entries row, so nothing here can
    // deadlock against a concurrent correction or another deletion.
    const segmentIds = run.segmentIds;

    const client = await pool.connect();
    try {
      await client.query("begin");
      // Same per-employee lock as the other Inputs writes and the Auto breaks
      // worker, so a scheduled-break check never acts on a half-made edit.
      await lockEmployeeForManualEntry(client, peekRow.employee_id);

      for (const segId of segmentIds) {
        const r = await client.query(
          `select id from time_entries where id = $1 and deleted_at is null and entry_type = 'work' for update`,
          [segId]
        );
        if (!r.rows[0]) {
          // A segment of this run was deleted or changed by someone else
          // since it was loaded — bail out rather than deleting a partial,
          // now-inconsistent subset of the run.
          await client.query("rollback");
          return res
            .status(409)
            .json({ error: "This activity log changed since it was loaded — please refresh and try again" });
        }
      }

      await applyActivityRunDeletion(client, {
        employeeId: peekRow.employee_id,
        segmentIds,
        dayEnd: end,
        actorId: req.employee!.id,
        reason: trimmedReason,
      });

      await client.query("commit");
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }

    res.json({ ok: true });
  })
);

// The deletion itself, shared by the single Delete above and the multi-row
// bulk delete below: soft-deletes one run's (already locked) segments, lets
// the work entry directly after it absorb the gap, and records both in the
// audit history. Runs inside the caller's transaction.
async function applyActivityRunDeletion(
  client: PoolClient,
  opts: { employeeId: string; segmentIds: string[]; dayEnd: Date; actorId: string; reason: string }
): Promise<void> {
  const { employeeId, segmentIds, dayEnd, actorId, reason } = opts;
  // Find the entry immediately following the deleted run, within this
  // same employee/workday — locked here (not just inferred from any
  // earlier unlocked read) so a concurrent change can't be missed. Bounded
  // by the run's own last segment's *stored* ended_at via a subquery rather
  // than a JS Date round-trip of it (same precision reasoning as the
  // end-time correction route above). Lock order stays ascending by time
  // (segments first, this row after — it's chronologically >= all of them),
  // consistent with every other multi-row lock in this file, so this can't
  // deadlock against a concurrent correction or another deletion.
  const nextRes = await client.query(
    `select id, entry_type, started_at from time_entries
     where employee_id = $1 and deleted_at is null
       and started_at >= (select ended_at from time_entries where id = $2)
       and started_at < $3
     order by started_at asc
     limit 1
     for update`,
    [employeeId, segmentIds[segmentIds.length - 1], dayEnd]
  );
  const next = nextRes.rows[0];
  // Only a work entry directly following the deleted run absorbs the
  // deleted interval, by extending backward to the deleted run's
  // original start. "Work start" is nothing but "the earliest surviving
  // work entry for the day" (see GET /daily above), so this is also
  // exactly what keeps it unchanged when the deleted run was itself the
  // day's first activity. A break is a protected workday boundary and is
  // never extended across or modified; if there's no next entry at all
  // within the day, there's nothing to extend either way.
  const shouldExtend = next && next.entry_type === "work";
  // The run's start as stored right now, inside this transaction — the
  // exact value the extension below writes.
  const runStartedAt: Date = (await client.query(`select started_at from time_entries where id = $1`, [segmentIds[0]])).rows[0]
    .started_at;

  await client.query(
    `update time_entries
     set deleted_at = now(), deleted_by_employee_id = $1, deletion_reason = $2
     where id = any($3::uuid[])`,
    [actorId, reason, segmentIds]
  );

  if (shouldExtend) {
    // Written via a subquery on the deleted run's first segment id, not a
    // JS Date round-trip — same full-precision-write reasoning as every
    // other correction route in this file. actual_started_at is cleared for
    // the same reason a real correction always clears it elsewhere (PATCH
    // /work-start above): the entry's original tap time no longer describes
    // anything about its new, extended start. Works identically whether
    // `next` is completed or still in progress — only started_at is touched.
    await client.query(
      `update time_entries
       set started_at = (select started_at from time_entries where id = $1), actual_started_at = null
       where id = $2`,
      [segmentIds[0], next.id]
    );
    await client.query(
      `insert into time_entry_corrections
         (time_entry_id, employee_id, changed_by_employee_id, field_name, old_value, new_value, reason)
       values ($1, $2, $3, 'started_at', $4, $5, $6)`,
      [next.id, employeeId, actorId, new Date(next.started_at).toISOString(), new Date(runStartedAt).toISOString(), AUTO_CORRECTION_REASON]
    );
  }

  await client.query(
    `insert into time_entry_deletions
       (employee_id, deleted_by_employee_id, deletion_type, affected_time_entry_ids, reason)
     values ($1, $2, 'activity_run', $3, $4)`,
    [employeeId, actorId, segmentIds, reason]
  );
}

// Deletes several activity logs (Ctrl/Cmd-selected on Inputs) at once. The
// client sends each log exactly as it saw it — that run's own segment ids —
// never just a run id: a run is only ever identified by its last segment
// (activityRuns.ts), and deleting one log can make the following entry
// extend back and merge with an earlier, UNselected log into a single run
// with that same id. Deleting by run id after such a merge would silently
// take the unselected log with it. Exact segment sets make that impossible.
//
// All-or-nothing, in one transaction: every set must still be exactly one
// current, finished run of the same employee and day (anything that
// changed since it was loaded refuses the whole request), then each run is
// deleted with the same applyActivityRunDeletion as the single Delete —
// earliest first, so a following work entry absorbs each gap exactly as if
// the logs had been deleted one at a time — with its own audit records.
const MAX_BULK_DELETE_RUNS = 100;
router.post(
  "/activity-runs/bulk-delete",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const raw = req.body?.runs;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_BULK_DELETE_RUNS) {
      return res.status(400).json({ error: `Between 1 and ${MAX_BULK_DELETE_RUNS} activity logs are required` });
    }
    const wellFormed = raw.every(
      (r: unknown) => Array.isArray(r) && r.length > 0 && r.every((id) => typeof id === "string" && UUID_RE.test(id))
    );
    if (!wellFormed) return res.status(400).json({ error: "One or more activity logs are invalid" });
    const requested = raw as string[][];
    const allIds = requested.flat();
    if (new Set(allIds).size !== allIds.length) {
      return res.status(400).json({ error: "An activity log was selected more than once" });
    }

    // Optional (older clients omit it): the employee the page is showing.
    // When sent, every selected log must belong to that employee.
    const expectedEmployeeId = req.body?.employeeId;
    if (expectedEmployeeId !== undefined && (typeof expectedEmployeeId !== "string" || !UUID_RE.test(expectedEmployeeId))) {
      return res.status(400).json({ error: "employeeId is invalid" });
    }

    const CHANGED = "One or more of the selected activity logs changed since they were loaded — please refresh and try again";
    let deletedCount = 0;
    const client = await pool.connect();
    try {
      await client.query("begin");
      // The same per-employee advisory lock Inputs edits and phone sync take
      // before any row lock, so everything below — the eligibility checks
      // and the regrouping into runs — is decided against a day nothing
      // else can change until this transaction ends. Unlocked peek purely
      // to learn which employee to lock when the client didn't say.
      let lockEmployeeId = expectedEmployeeId as string | undefined;
      if (!lockEmployeeId) {
        const owner = await client.query(`select employee_id from time_entries where id = $1`, [allIds[0]]);
        if (!owner.rows[0]) {
          await client.query("rollback");
          return res.status(409).json({ error: CHANGED });
        }
        lockEmployeeId = owner.rows[0].employee_id as string;
      }
      await lockEmployeeForManualEntry(client, lockEmployeeId);

      const { rows: entries } = await client.query(
        `select id, employee_id, entry_type, started_at, ended_at, deleted_at from time_entries where id = any($1::uuid[])`,
        [allIds]
      );
      if (entries.length !== allIds.length) {
        await client.query("rollback");
        return res.status(409).json({ error: CHANGED });
      }
      if (entries.some((e) => e.employee_id !== lockEmployeeId)) {
        await client.query("rollback");
        return expectedEmployeeId
          ? res.status(409).json({ error: "Every selected activity log must belong to the employee shown" })
          : res.status(400).json({ error: "Selected activity logs must all belong to one employee on one day" });
      }
      if (entries.some((e) => e.entry_type !== "work")) {
        await client.query("rollback");
        return res.status(409).json({ error: "Only work activity logs can be deleted" });
      }
      // A retry of a request that already committed: every selected segment
      // is already gone, so there's nothing left to do.
      if (entries.every((e) => e.deleted_at)) {
        await client.query("rollback");
        return res.json({ ok: true, deleted: 0, alreadyDeleted: true });
      }
      if (entries.some((e) => e.deleted_at)) {
        await client.query("rollback");
        return res.status(409).json({ error: CHANGED });
      }
      if (entries.some((e) => e.ended_at === null)) {
        await client.query("rollback");
        return res.status(409).json({ error: "An in-progress activity cannot be deleted from this screen" });
      }
      const employeeId = lockEmployeeId;
      const dateStr = calendarDateInAppTimezone(new Date(entries[0].started_at));
      const { start, end } = getDayBoundsUtc(dateStr);
      if (entries.some((e) => new Date(e.started_at) < start || new Date(e.started_at) >= end)) {
        await client.query("rollback");
        return res.status(400).json({ error: "Selected activity logs must all belong to one employee on one day" });
      }

      // Each requested set must be exactly one current run — regrouped the
      // same way GET /daily and the single Delete do.
      const dayRows = await client.query(
        `select id, entry_type, activity_id, started_at, ended_at, greenhouse_row_id, carrier_id
         from time_entries
         where employee_id = $1 and started_at >= $2 and started_at < $3 and deleted_at is null
         order by started_at asc`,
        [employeeId, start, end]
      );
      const { runs } = groupIntoActivityRuns(
        dayRows.rows.map((r) => ({
          id: r.id,
          entry_type: r.entry_type,
          activity_id: r.activity_id,
          started_at: r.started_at,
          ended_at: r.ended_at,
          greenhouse_row_id: r.greenhouse_row_id,
          carrier_id: r.carrier_id,
          density_type: null,
          density_count_per_row: null,
          rollover_of_entry_id: null,
        }))
      );
      const runKey = (ids: string[]) => [...ids].sort().join(",");
      const runByKey = new Map(runs.map((r) => [runKey(r.segmentIds), r]));
      const toDelete = requested.map((ids) => runByKey.get(runKey(ids)));
      if (toDelete.some((r) => !r || r.isOpen)) {
        await client.query("rollback");
        return res.status(409).json({ error: CHANGED });
      }
      // Earliest first — see this route's header.
      const ordered = (toDelete as NonNullable<(typeof toDelete)[number]>[]).sort(
        (a, b) => a.startedAt.getTime() - b.startedAt.getTime()
      );

      // Lock every selected segment, ascending by time like every other
      // multi-row lock in this file, and re-check none changed.
      const locked = await client.query(
        `select id from time_entries
         where id = any($1::uuid[]) and deleted_at is null and entry_type = 'work' and ended_at is not null
         order by started_at asc
         for update`,
        [allIds]
      );
      if (locked.rows.length !== allIds.length) {
        await client.query("rollback");
        return res.status(409).json({ error: CHANGED });
      }
      for (const run of ordered) {
        await applyActivityRunDeletion(client, {
          employeeId,
          segmentIds: run.segmentIds,
          dayEnd: end,
          actorId: req.employee!.id,
          reason: ACTIVITY_LOG_DELETION_REASON,
        });
      }
      await client.query("commit");
      deletedCount = ordered.length;
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }

    res.json({ ok: true, deleted: deletedCount });
  })
);

// Creates a new activity log anywhere in the day — before, between, or
// after existing entries — unlike POST /work-start above, which only ever
// applies to a currently-blank day. Reuses the identical activity/question/
// row/carrier rules (activitySelection.ts) a mobile activity start or
// change uses; the only genuinely new logic here is resolving the new
// entry's [startTime, endTime) against anything that already exists.
//
// For a BOUNDED entry (endTime given — the common case), an admin's manual
// activity is authoritative for the exact range they typed: if it lands at
// the START or END of an existing entry, that boundary is trimmed to make
// room (see planActivityInsertion in manualTimeEntries.ts) rather than
// rejecting the request — this is what lets an admin backdate a forgotten
// work start and then log what the employee was actually doing before
// their real first activity's original start, without first having to
// manually shrink that activity themselves. A break entry fully inside the
// new range is left untouched (breaks are never trimmed or moved). Only a
// case that would require SPLITTING an existing entry (the new range sits
// entirely inside it) or silently DELETING one (the new range completely
// covers it) is still rejected — this endpoint only ever trims one
// boundary of one entry, it never splits or removes one.
//
// An OPEN-ENDED entry (no endTime — a currently-in-progress activity) keeps
// the simpler behavior: any overlap at all is rejected, unchanged.
//
// Opt-in fields used by the sidebar's "Add employee to this day" modal
// (AddEmployeeToDayModal.tsx) and absent from Add activity's own requests, so
// its behavior above is unchanged:
//   - addEmployeeToDay: true — that modal's mode. Implies overlapPolicy
//     "reject"; uses ADD_EMPLOYEE_TO_DAY_REASON as the creation reason (the
//     modal has no Reason field, any `reason` sent is ignored); and rechecks,
//     inside the per-employee lock, that the employee still has no work on
//     `date` — phone sync or another supervisor may have added some since
//     the picker loaded — answering 409 { code: "EMPLOYEE_HAS_WORK" }
//     without creating anything.
//   - overlapPolicy: "reject" turns the boundary trimming off — a bounded
//     entry is then rejected on ANY overlap, exactly like an open-ended one.
//     That modal records a whole forgotten-phone stint and must never
//     silently shorten something already on the day (a phone entry that
//     did sync, or another supervisor's manual entry).
//   - idempotencyKey (a client-generated UUID, stored in the existing
//     time_entries.idempotency_key column instead of a server-generated
//     one): a retry of a request that already committed — its response
//     lost to a timeout, say — returns 200 { duplicate: true } instead of
//     creating a second copy or a confusing overlap error. Checked inside
//     the per-employee lock, so two concurrent copies can't both insert.
router.post(
  "/activities",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const { employeeId, date, activityId, answers, startTime, endTime, reason } = req.body as {
      employeeId?: string;
      date?: string;
      activityId?: string;
      answers?: { questionId?: string; greenhouseRowId?: string; carrierId?: string }[];
      startTime?: string;
      // Absent/null creates a currently-in-progress (open) entry — allowed
      // only when nothing else exists at or after startTime (checked
      // below), the same "at most one open entry" invariant the mobile app
      // maintains via its own single-open-row unique index.
      endTime?: string | null;
      reason?: string;
    };
    const { idempotencyKey, addEmployeeToDay } = req.body as { idempotencyKey?: unknown; addEmployeeToDay?: unknown };
    let { overlapPolicy } = req.body as { overlapPolicy?: unknown };
    if (addEmployeeToDay !== undefined && typeof addEmployeeToDay !== "boolean") {
      return res.status(400).json({ error: "addEmployeeToDay must be a boolean" });
    }
    if (!employeeId || !UUID_RE.test(employeeId)) {
      return res.status(400).json({ error: "A valid employeeId is required" });
    }
    if (!isValidDate(date)) {
      return res.status(400).json({ error: "A valid date (YYYY-MM-DD) is required" });
    }
    const creationReason = addEmployeeToDay ? ADD_EMPLOYEE_TO_DAY_REASON : reason;
    if (!isValidReason(creationReason)) {
      return res.status(400).json({ error: `A reason of at least ${MIN_REASON_LENGTH} characters is required` });
    }
    if (overlapPolicy !== undefined && overlapPolicy !== "trim" && overlapPolicy !== "reject") {
      return res.status(400).json({ error: 'overlapPolicy must be "trim" or "reject"' });
    }
    if (addEmployeeToDay) overlapPolicy = "reject";
    if (idempotencyKey !== undefined && (typeof idempotencyKey !== "string" || !UUID_RE.test(idempotencyKey))) {
      return res.status(400).json({ error: "idempotencyKey must be a UUID" });
    }
    if (!startTime || isNaN(Date.parse(startTime))) {
      return res.status(400).json({ error: "A valid startTime is required" });
    }
    const start = new Date(startTime);
    if (calendarDateInAppTimezone(start) !== date) {
      return res.status(422).json({ error: "The start time must be on the selected date" });
    }

    let end: Date | null = null;
    if (endTime !== undefined && endTime !== null && endTime !== "") {
      if (isNaN(Date.parse(endTime))) {
        return res.status(400).json({ error: "A valid endTime is required, or leave it blank for an in-progress activity" });
      }
      end = new Date(endTime);
      if (end.getTime() <= start.getTime()) {
        return res.status(422).json({ error: "End time must be after start time" });
      }
      if (calendarDateInAppTimezone(end) !== date) {
        return res.status(422).json({ error: "The end time must be on the same date as the start time" });
      }
    }

    const empCheck = await pool.query("select id from employees where id = $1 and is_active = true", [employeeId]);
    if (!empCheck.rows[0]) return res.status(404).json({ error: "Employee not found or inactive" });

    const validation = await validateActivityAndAnswers(pool, activityId ?? "", employeeId, answers);
    if (!validation.ok) return res.status(400).json({ error: validation.error });

    const client = await pool.connect();
    try {
      await client.query("begin");
      await lockEmployeeForManualEntry(client, employeeId);

      if (idempotencyKey) {
        const prior = await client.query(`select employee_id from time_entries where idempotency_key = $1`, [
          idempotencyKey,
        ]);
        if (prior.rows[0]) {
          await client.query("rollback");
          if (prior.rows[0].employee_id !== employeeId) {
            return res.status(409).json({ error: "This request key was already used for a different employee." });
          }
          return res.status(200).json({ ok: true, duplicate: true });
        }
      }

      if (addEmployeeToDay) {
        const { start: dayStart, end: dayEnd } = getDayBoundsUtc(date);
        const hasWork = await client.query(
          `select ${WORK_ON_DATE_EXISTS_SQL} as has_work from employees e where e.id = $3`,
          [dayStart, dayEnd, employeeId]
        );
        if (hasWork.rows[0]?.has_work) {
          await client.query("rollback");
          return res.status(409).json({
            code: "EMPLOYEE_HAS_WORK",
            error: "This employee now has work recorded for this day, so nothing was added. Choose another employee, or edit their day from the sidebar.",
          });
        }
      }

      if (end && overlapPolicy === "reject") {
        const conflict = await findOverlappingEntry(client, employeeId, start, end);
        if (conflict) {
          await client.query("rollback");
          return res.status(409).json({
            error: `This time overlaps ${describeConflict(conflict)}. Change the times, or edit the existing entry from this employee's day.`,
          });
        }
      } else if (end) {
        // Bounded entry — resolve boundary overlaps by trimming, only
        // reject a case that would need a split or a silent delete (see
        // planActivityInsertion's own comment).
        const plan = await planActivityInsertion(client, employeeId, start, end);
        if (!plan.ok) {
          await client.query("rollback");
          return res.status(409).json({ error: plan.error });
        }
        for (const trim of plan.trims) {
          await client.query(`update time_entries set ${trim.field} = $1 where id = $2`, [trim.newValue, trim.id]);
          await client.query(
            `insert into time_entry_corrections
               (time_entry_id, employee_id, changed_by_employee_id, field_name, old_value, new_value, reason)
             values ($1, $2, $3, $4, $5, $6, $7)`,
            [
              trim.id,
              employeeId,
              req.employee!.id,
              trim.field,
              trim.oldValue.toISOString(),
              trim.newValue.toISOString(),
              AUTO_CORRECTION_REASON,
            ]
          );
        }
      } else {
        // Open-ended (in-progress) entry — any overlap at all is rejected,
        // same as before; trimming an entry to make room for an activity
        // with no known end time isn't something this endpoint attempts.
        const conflict = await findOverlappingEntry(client, employeeId, start, end);
        if (conflict) {
          await client.query("rollback");
          return res.status(409).json({
            error: `An in-progress entry can't be created — it would conflict with ${describeConflict(conflict)}. Resolve the existing entry first.`,
          });
        }
      }

      const { densityType, densityCountPerRow } = await resolveDensitySnapshot(
        client,
        activityId as string,
        validation.validatedRowId
      );

      await client.query(
        `insert into time_entries
           (employee_id, device_id, entry_type, activity_id, idempotency_key, started_at, ended_at, source,
            greenhouse_row_id, carrier_id, density_type, density_count_per_row,
            created_by_employee_id, creation_reason)
         values ($1, null, 'work', $2, coalesce($11::uuid, gen_random_uuid()), $3, $4, 'manual', $5, $6, $7, $8, $9, $10)`,
        [
          employeeId,
          activityId,
          start,
          end,
          validation.validatedRowId,
          validation.validatedCarrierId,
          densityType,
          densityCountPerRow,
          req.employee!.id,
          creationReason.trim(),
          idempotencyKey ?? null,
        ]
      );

      await client.query("commit");
    } catch (err) {
      await client.query("rollback");
      // A phone's own sync (mobileTime.ts's openEntry) doesn't take this
      // route's advisory lock, so it can open an entry for the same employee
      // between the overlap check above and this insert. The one-open-entry
      // index then rejects the second open row; report that as the conflict
      // it is rather than a 500.
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr.code === "23505" && pgErr.constraint === "idx_time_entries_one_open_per_employee") {
        return res.status(409).json({
          error:
            "This employee already has an in-progress entry (it may have just synced from their phone). Refresh and review their day first.",
        });
      }
      throw err;
    } finally {
      client.release();
    }

    res.status(201).json({ ok: true });
  })
);

// Creates a new break, using the exact same model a phone-recorded break
// uses (entry_type = 'break', activity_id null, is_paid/break_profile_item_id
// set the same way — see mobileTime.ts's break/start) so it flows through
// every existing calculation (paid/unpaid totals, reconciliation) with no
// special-casing. `breakProfileItemId` ties it to one of the employee's
// assigned break profile's scheduled items — its configured start/end
// time-of-day and paid status are the sole authority for a preset break;
// startTime/endTime/isPaid in the request body are never trusted for one
// (the Inputs Add Break modal no longer even sends them for a preset — see
// AddBreakModal.tsx), the same way a mobile fixed-break match resolves its
// own boundaries server-side rather than trusting whatever the phone sent.
// Omitting breakProfileItemId creates a "Custom" break not tied to any
// scheduled item, whose exact start/end and paid/unpaid status the
// administrator sets directly — unchanged, no automatic rounding.
router.post(
  "/breaks",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const { employeeId, date, breakProfileItemId, isPaid, startTime, endTime } = req.body as {
      employeeId?: string;
      date?: string;
      breakProfileItemId?: string | null;
      isPaid?: boolean;
      startTime?: string;
      endTime?: string;
    };
    if (!employeeId || !UUID_RE.test(employeeId)) {
      return res.status(400).json({ error: "A valid employeeId is required" });
    }
    if (!isValidDate(date)) {
      return res.status(400).json({ error: "A valid date (YYYY-MM-DD) is required" });
    }

    const empRes = await pool.query(
      "select id, break_profile_id from employees where id = $1 and is_active = true",
      [employeeId]
    );
    const employee = empRes.rows[0];
    if (!employee) return res.status(404).json({ error: "Employee not found or inactive" });

    let start: Date;
    let end: Date;
    let resolvedIsPaid: boolean;
    let validatedItemId: string | null = null;
    if (breakProfileItemId) {
      if (!UUID_RE.test(breakProfileItemId)) {
        return res.status(400).json({ error: "Invalid breakProfileItemId" });
      }
      // Must belong to the employee's own currently-assigned profile — not
      // just any profile's item — same as how a mobile fixed-break match
      // only ever considers the employee's own assigned profile
      // (mobileTime.ts's loadActiveFixedItems).
      const itemRes = await pool.query(
        `select bpi.id, bpi.start_time, bpi.end_time, bpi.is_paid
         from break_profile_items bpi
         join break_profiles bp on bp.id = bpi.break_profile_id and bp.is_active = true
         where bpi.id = $1 and bpi.is_active = true and bpi.break_profile_id = $2`,
        [breakProfileItemId, employee.break_profile_id]
      );
      if (!itemRes.rows[0]) {
        return res.status(400).json({ error: "This break type is not on the employee's assigned break profile" });
      }
      const item = itemRes.rows[0];
      // Combines the item's configured time-of-day with the selected
      // calendar date in APP_TIMEZONE — the same pattern
      // breakReconciliation.ts's auto-add already uses for the identical
      // "scheduled time-of-day + a date -> a real UTC instant" problem.
      // date is already validated as YYYY-MM-DD by isValidDate above.
      const [y, mo, d] = (date as string).split("-").map(Number);
      const [sh, sm, ss] = parseTimeParts(item.start_time);
      const [eh, em, es] = parseTimeParts(item.end_time);
      start = zonedWallTimeToUtc(y, mo, d, sh, sm, ss);
      end = zonedWallTimeToUtc(y, mo, d, eh, em, es);
      resolvedIsPaid = item.is_paid;
      validatedItemId = breakProfileItemId;
    } else {
      // Custom — exact administrator-entered time, never rounded.
      if (!startTime || isNaN(Date.parse(startTime)) || !endTime || isNaN(Date.parse(endTime))) {
        return res.status(400).json({ error: "A valid startTime and endTime are required" });
      }
      start = new Date(startTime);
      end = new Date(endTime);
      if (calendarDateInAppTimezone(start) !== date || calendarDateInAppTimezone(end) !== date) {
        return res.status(422).json({ error: "The break's start and end time must be on the selected date" });
      }
      if (typeof isPaid !== "boolean") {
        return res.status(400).json({ error: "isPaid is required for a custom break" });
      }
      resolvedIsPaid = isPaid;
    }
    if (end.getTime() <= start.getTime()) {
      return res.status(422).json({ error: "End time must be after start time" });
    }

    const client = await pool.connect();
    try {
      await client.query("begin");
      await lockEmployeeForManualEntry(client, employeeId);

      // A configured break type can only exist once per employee per date,
      // regardless of how the existing one got there (a real phone tap,
      // auto-add reconciliation, or an earlier Add Break) — checked inside
      // the advisory-locked transaction so a double Save (two
      // near-simultaneous submissions of the same preset, or an
      // already-open browser tab re-submitting after someone else already
      // added it) can never create two rows. This is a genuine idempotent
      // no-op, not an error: the admin's intent ("this break should exist
      // for this employee today") is already satisfied, so the response
      // looks like success — carrying the existing row — rather than a
      // rejection the Inputs page would have to show as a failure. Custom
      // breaks have no breakProfileItemId and are never subject to this
      // check.
      if (validatedItemId) {
        const dup = await client.query(
          `select id, started_at, ended_at, is_paid from time_entries
           where employee_id = $1 and break_profile_item_id = $2 and scheduled_break_date = $3 and deleted_at is null
           limit 1`,
          [employeeId, validatedItemId, date]
        );
        if (dup.rows[0]) {
          await client.query("rollback");
          return res.status(200).json({
            ok: true,
            result: "already_exists",
            break: {
              id: dup.rows[0].id,
              startedAt: dup.rows[0].started_at,
              endedAt: dup.rows[0].ended_at,
              isPaid: dup.rows[0].is_paid,
            },
          });
        }
      }

      // Resolves any work entry(s) the requested range overlaps into
      // trims/splits/deletions instead of rejecting outright — see
      // planBreakInsertion's own comment. Still rejects an overlap with an
      // existing break or an open-ended work entry, unchanged from before.
      const plan = await planBreakInsertion(client, employeeId, start, end);
      if (!plan.ok) {
        await client.query("rollback");
        return res.status(409).json({ error: plan.error });
      }

      await applyBreakInsertionPlan(client, employeeId, req.employee!.id, plan, {
        trimReason: AUTO_CORRECTION_REASON,
        deletionReason: BREAK_SPLIT_DELETION_REASON,
        continuationReason: BREAK_MANUAL_ADD_REASON,
      });

      await insertBreakEntry(client, {
        employeeId,
        start,
        end,
        breakProfileItemId: validatedItemId,
        scheduledBreakDate: date,
        isPaid: resolvedIsPaid,
        actingEmployeeId: req.employee!.id,
        creationReason: BREAK_MANUAL_ADD_REASON,
      });

      await client.query("commit");
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }

    res.status(201).json({ ok: true });
  })
);

// Adds every configured break preset that's missing from the employee's day
// AND fully falls inside their actual work window (recorded work start
// through work finish) — the "Add All Applicable Breaks" button next to the
// single Add Break flow above. Computes the applicable set itself from live
// data rather than trusting a client-supplied list (the same "server is the
// sole authority" convention POST /breaks already follows for a single
// preset's resolved time), and applies every resulting break in one
// transaction via the exact same planBreakInsertion / applyBreakInsertionPlan
// / insertBreakEntry helpers POST /breaks itself uses per break — so the
// split/trim/merge behavior around each inserted break is identical, never a
// second, looser implementation of that logic. If ANY candidate fails to
// plan (a genuine race — e.g. another admin adds a conflicting entry between
// this request's own read and its lock), the whole request rolls back;
// nothing is added, matching POST /breaks's own reject-everything-or-commit
// shape at the level of one break, extended here to a whole batch.
router.post(
  "/breaks/add-all",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const { employeeId, date } = req.body as { employeeId?: string; date?: string };
    if (!employeeId || !UUID_RE.test(employeeId)) {
      return res.status(400).json({ error: "A valid employeeId is required" });
    }
    if (!isValidDate(date)) {
      return res.status(400).json({ error: "A valid date (YYYY-MM-DD) is required" });
    }

    const empRes = await pool.query(
      "select id, break_profile_id from employees where id = $1 and is_active = true",
      [employeeId]
    );
    const employee = empRes.rows[0];
    if (!employee) return res.status(404).json({ error: "Employee not found or inactive" });

    const added: { id: string; breakProfileItemId: string; name: string | null; startedAt: string; endedAt: string; isPaid: boolean }[] = [];

    const client = await pool.connect();
    try {
      await client.query("begin");
      await lockEmployeeForManualEntry(client, employeeId);

      // Fresh read, inside the lock — the same day's-entries shape /daily
      // itself builds workdayEntries from (see computeWorkdayTotals's own
      // caller above), so the work window computed here can never disagree
      // with what the Inputs page already shows for this date.
      const { start: dayStart, end: dayEnd } = getDayBoundsUtc(date as string);
      const { rows: entryRows } = await client.query(
        `select entry_type, started_at, ended_at, is_paid, break_profile_item_id
         from time_entries
         where employee_id = $1 and deleted_at is null
           and started_at >= $2 and started_at < $3
         order by started_at asc`,
        [employeeId, dayStart, dayEnd]
      );

      const workdayEntries: WorkdayBoundaryEntry[] = entryRows.map((r) => ({
        entryType: r.entry_type,
        startedAt: r.started_at,
        endedAt: r.ended_at,
        isPaid: r.is_paid,
      }));
      const { workStartTime, workEndTime } = computeWorkdayTotals(workdayEntries);

      // No work window to check a preset against yet — no work recorded at
      // all, or the day is still open (something hasn't ended). Nothing is
      // "missing" until the day is complete; this is a genuine success with
      // nothing to do, not an error.
      if (!workStartTime || !workEndTime || !employee.break_profile_id) {
        await client.query("commit");
        return res.status(200).json({ ok: true, added: [] });
      }

      const { rows: itemRows } = await client.query(
        `select bpi.id, bpi.name, bpi.start_time, bpi.end_time, bpi.is_paid
         from break_profile_items bpi
         join break_profiles bp on bp.id = bpi.break_profile_id and bp.is_active = true
         where bpi.break_profile_id = $1 and bpi.is_active = true
         order by bpi.sort_order`,
        [employee.break_profile_id]
      );

      const existingBreaks = entryRows.filter((r) => r.entry_type === "break");
      const existingItemIds = new Set<string>(
        existingBreaks.map((r) => r.break_profile_item_id).filter((id: string | null): id is string => id !== null)
      );

      const [y, mo, d] = (date as string).split("-").map(Number);
      const candidates = itemRows
        .filter((item) => !existingItemIds.has(item.id))
        .map((item) => {
          const [sh, sm, ss] = parseTimeParts(item.start_time);
          const [eh, em, es] = parseTimeParts(item.end_time);
          return { item, start: zonedWallTimeToUtc(y, mo, d, sh, sm, ss), end: zonedWallTimeToUtc(y, mo, d, eh, em, es) };
        })
        // Fully inside the work window — never extends beyond work start
        // or finish (boundary-touching is fine, "beyond" is not).
        .filter(({ start, end }) => start.getTime() >= workStartTime.getTime() && end.getTime() <= workEndTime.getTime())
        // Excludes anything overlapping an ALREADY-recorded break of any
        // kind — another preset, or a custom break someone already typed
        // into that slot — not just an exact duplicate of the same preset
        // (already excluded above by id). Two breaks can never overlap
        // (planBreakInsertion's own invariant for a single Add Break); this
        // keeps that true for a whole batch without ever attempting, and
        // then rejecting, an insertion that was never going to succeed.
        .filter(({ start, end }) => {
          return !existingBreaks.some((b) => {
            const existingStart = new Date(b.started_at).getTime();
            const existingEnd = b.ended_at ? new Date(b.ended_at).getTime() : Infinity;
            return start.getTime() < existingEnd && end.getTime() > existingStart;
          });
        })
        .sort((a, b) => a.start.getTime() - b.start.getTime());

      if (candidates.length === 0) {
        await client.query("commit");
        return res.status(200).json({ ok: true, added: [] });
      }

      for (const { item, start, end } of candidates) {
        const plan = await planBreakInsertion(client, employeeId, start, end);
        if (!plan.ok) {
          await client.query("rollback");
          return res.status(409).json({ error: plan.error });
        }

        await applyBreakInsertionPlan(client, employeeId, req.employee!.id, plan, {
          trimReason: AUTO_CORRECTION_REASON,
          deletionReason: BREAK_SPLIT_DELETION_REASON,
          continuationReason: BREAK_MANUAL_ADD_REASON,
        });

        const insertedId = await insertBreakEntry(client, {
          employeeId,
          start,
          end,
          breakProfileItemId: item.id,
          scheduledBreakDate: date as string,
          isPaid: item.is_paid,
          actingEmployeeId: req.employee!.id,
          creationReason: BREAK_MANUAL_ADD_REASON,
        });

        added.push({
          id: insertedId,
          breakProfileItemId: item.id,
          name: item.name,
          startedAt: start.toISOString(),
          endedAt: end.toISOString(),
          isPaid: item.is_paid,
        });
      }

      await client.query("commit");
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }

    res.status(added.length > 0 ? 201 : 200).json({ ok: true, added });
  })
);

interface BreakCorrectionPlanOk {
  ok: true;
  breakId: string;
  employeeId: string;
  oldStart: Date;
  oldEnd: Date;
  newStart: Date;
  newEnd: Date;
  startChanged: boolean;
  endChanged: boolean;
  trims: Extract<BreakInsertionPlan, { ok: true }>["trims"];
  continuations: Extract<BreakInsertionPlan, { ok: true }>["continuations"];
  deletions: Extract<BreakInsertionPlan, { ok: true }>["deletions"];
}
type BreakCorrectionPlanResult = BreakCorrectionPlanOk | { ok: false; status: number; error: string };

// Shared by PATCH /breaks/:id (applies the plan) and POST
// /breaks/:id/correction-preview (describes it, then always rolls back) —
// having exactly one function compute what a correction WOULD do is what
// guarantees the preview the admin sees before Save can never disagree
// with what Save actually does.
//
// Reuses planBreakInsertion — the same trim/split/delete classification
// POST /breaks (Add Break) already uses — against the break's CORRECTED
// [newStart, newEnd) range, with the break's own row excluded from its own
// overlap check (planBreakInsertion's excludeEntryId). This is what
// replaces the old single-adjacent-entry-only reattachment logic: any
// number of work entries the corrected range now reaches into are each
// individually trimmed, split, or (if entirely covered) soft-deleted,
// exactly like a brand-new break would resolve against the same schedule.
// A shrinking correction naturally touches nothing — the work entries that
// used to sit at the OLD, wider boundary were already trimmed away from it
// by whatever action produced that boundary; nothing here ever GROWS an
// existing entry, so shortening a break can never invent work time.
//
// Caller must run this inside a transaction, immediately after
// lockEmployeeForManualEntry(client, <the break's own employee_id>) — this
// function (via planBreakInsertion) takes `for update` locks on every row
// it examines, including the break's own.
async function computeBreakCorrectionPlan(
  client: PoolClient,
  breakId: string,
  startTime: string | undefined,
  endTime: string | undefined
): Promise<BreakCorrectionPlanResult> {
  if (startTime === undefined && endTime === undefined) {
    return { ok: false, status: 400, error: "startTime and/or endTime is required" };
  }
  if (startTime !== undefined && (typeof startTime !== "string" || isNaN(Date.parse(startTime)))) {
    return { ok: false, status: 400, error: "A valid startTime is required" };
  }
  if (endTime !== undefined && (typeof endTime !== "string" || isNaN(Date.parse(endTime)))) {
    return { ok: false, status: 400, error: "A valid endTime is required" };
  }

  const targetRes = await client.query(
    `select id, employee_id, entry_type, started_at, ended_at, deleted_at
     from time_entries where id = $1 for update`,
    [breakId]
  );
  const target = targetRes.rows[0];
  if (!target || target.deleted_at) return { ok: false, status: 404, error: "Break not found" };
  if (target.entry_type !== "break") return { ok: false, status: 409, error: "Only a break can be corrected here" };
  if (target.ended_at === null) return { ok: false, status: 409, error: "An in-progress break cannot be corrected here" };

  const oldStart = new Date(target.started_at);
  const oldEnd = new Date(target.ended_at);
  const newStart = startTime !== undefined ? new Date(startTime) : oldStart;
  const newEnd = endTime !== undefined ? new Date(endTime) : oldEnd;

  if (newStart.getTime() >= newEnd.getTime()) {
    return { ok: false, status: 422, error: "Start time must be before end time" };
  }
  if (
    calendarDateInAppTimezone(oldStart) !== calendarDateInAppTimezone(newStart) ||
    calendarDateInAppTimezone(oldStart) !== calendarDateInAppTimezone(newEnd)
  ) {
    return { ok: false, status: 422, error: "The corrected times must stay on the same date as the break" };
  }

  // Excludes this break's own (not-yet-updated) row from its own overlap
  // check — without this, a break being corrected would always appear to
  // conflict with itself. Any OTHER break found overlapping [newStart,
  // newEnd) still rejects outright (planBreakInsertion never merges two
  // breaks), and any open-ended work entry overlapping it also still
  // rejects — both unchanged from before.
  const plan = await planBreakInsertion(client, target.employee_id, newStart, newEnd, breakId);
  if (!plan.ok) {
    return { ok: false, status: 409, error: plan.error };
  }

  return {
    ok: true,
    breakId: target.id,
    employeeId: target.employee_id,
    oldStart,
    oldEnd,
    newStart,
    newEnd,
    startChanged: newStart.getTime() !== oldStart.getTime(),
    endChanged: newEnd.getTime() !== oldEnd.getTime(),
    trims: plan.trims,
    continuations: plan.continuations,
    deletions: plan.deletions,
  };
}

router.patch(
  "/breaks/:id",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid break id" });
    const { startTime, endTime, reason, confirmed, confirmAsRecorded } = req.body as {
      startTime?: string;
      endTime?: string;
      reason?: unknown;
      confirmed?: unknown;
      confirmAsRecorded?: unknown;
    };

    const client = await pool.connect();
    try {
      await client.query("begin");

      // The advisory employee lock must be taken before ANY row lock
      // (including computeBreakCorrectionPlan's own, via
      // planBreakInsertion) — same ordering every other manual-entry
      // mutation in this file uses (POST /breaks, POST /activities), so a
      // concurrent Add Break / Add Activity / break correction for the
      // same employee can never race past each other's overlap checks.
      // Unlocked peek first, purely to learn which employee to lock —
      // re-validated for real inside computeBreakCorrectionPlan's own
      // `for update` read.
      const ownerPeek = await client.query(`select employee_id from time_entries where id = $1`, [id]);
      if (!ownerPeek.rows[0]) {
        await client.query("rollback");
        return res.status(404).json({ error: "Break not found" });
      }
      await lockEmployeeForManualEntry(client, ownerPeek.rows[0].employee_id);

      // A break a cut-off closed (at midnight, or the end-of-day backstop)
      // and nobody has reviewed: its end time was set by the system, not by
      // the employee. Correcting it changes paid hours, so it needs an
      // explicit confirmation and a typed reason, both recorded in
      // time_entry_corrections. "Confirm as recorded" keeps the times and
      // only records the review. Nothing is ever changed automatically.
      const reviewRes = await client.query(
        `select te.id, te.employee_id, te.entry_type, te.started_at, te.ended_at, te.auto_closed_at, te.deleted_at,
                case when te.ended_at is not null then ${BREAK_REVIEWED_SQL("te")} else false end as reviewed
         from time_entries te where te.id = $1 for update`,
        [id]
      );
      const reviewTarget = reviewRes.rows[0];
      const needsReview =
        !!reviewTarget &&
        !reviewTarget.deleted_at &&
        reviewTarget.entry_type === "break" &&
        breakNeedsReview(
          new Date(reviewTarget.started_at),
          reviewTarget.ended_at ? new Date(reviewTarget.ended_at) : null,
          reviewTarget.auto_closed_at,
          reviewTarget.reviewed
        );
      if (needsReview && (confirmed !== true || !isValidReason(reason))) {
        await client.query("rollback");
        return res.status(422).json({
          error: `This break was closed automatically and needs review: confirm the break times and give a reason (at least ${MIN_REASON_LENGTH} characters)`,
        });
      }
      if (reason !== undefined && !isValidReason(reason)) {
        await client.query("rollback");
        return res.status(400).json({ error: `A reason must be at least ${MIN_REASON_LENGTH} characters` });
      }
      const correctionReason = isValidReason(reason) ? reason.trim() : AUTO_CORRECTION_REASON;
      if (confirmAsRecorded === true) {
        if (!needsReview) {
          await client.query("rollback");
          return res.status(409).json({ error: "Only a break that needs review can be confirmed as recorded" });
        }
        const recordedEnd = new Date(reviewTarget.ended_at).toISOString();
        await client.query(
          `insert into time_entry_corrections
             (time_entry_id, employee_id, changed_by_employee_id, field_name, old_value, new_value, reason)
           values ($1, $2, $3, 'ended_at', $4, $4, $5)`,
          [id, reviewTarget.employee_id, req.employee!.id, recordedEnd, correctionReason]
        );
        await client.query("commit");
        return res.json({ ok: true, confirmedAsRecorded: true });
      }

      const planResult = await computeBreakCorrectionPlan(client, id, startTime, endTime);
      if (!planResult.ok) {
        await client.query("rollback");
        return res.status(planResult.status).json({ error: planResult.error });
      }
      const { employeeId, oldStart, oldEnd, newStart, newEnd, startChanged, endChanged, trims, continuations, deletions } =
        planResult;

      const auditInsert = (entryId: string, field: "started_at" | "ended_at", oldVal: Date, newVal: Date) =>
        client.query(
          `insert into time_entry_corrections
             (time_entry_id, employee_id, changed_by_employee_id, field_name, old_value, new_value, reason)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [entryId, employeeId, req.employee!.id, field, oldVal.toISOString(), newVal.toISOString(), correctionReason]
        );

      // Trims — each clears its OWN changed boundary's actual_* value too
      // (same "an admin correction supersedes rounding/schedule-match
      // evidence" reasoning the break's own update below already applies,
      // and every other correction route in this file already applies to
      // itself) — a work entry trimmed as a side effect of this break
      // correction is exact-administrator-entered from that moment on,
      // not still carrying stale evidence for a "Rounded" badge that no
      // longer describes its new boundary.
      for (const trim of trims) {
        const actualColumn = trim.field === "started_at" ? "actual_started_at" : "actual_ended_at";
        await client.query(`update time_entries set ${trim.field} = $1, ${actualColumn} = null where id = $2`, [
          trim.newValue,
          trim.id,
        ]);
        await auditInsert(trim.id, trim.field, trim.oldValue, trim.newValue);
      }

      // Fully-covered work entries — soft-deleted with the same audit
      // convention every other admin-initiated deletion in this file uses.
      for (const del of deletions) {
        await client.query(
          `update time_entries set deleted_at = now(), deleted_by_employee_id = $1, deletion_reason = $2 where id = $3`,
          [req.employee!.id, BREAK_CORRECTION_SPLIT_DELETION_REASON, del.id]
        );
        await client.query(
          `insert into time_entry_deletions
             (employee_id, deleted_by_employee_id, deletion_type, affected_time_entry_ids, reason)
           values ($1, $2, 'activity_run', $3, $4)`,
          [employeeId, req.employee!.id, [del.id], BREAK_CORRECTION_SPLIT_DELETION_REASON]
        );
      }

      // Split continuations — the "resumes after the break" second half,
      // preserving activity/row/carrier/density/device exactly as the
      // original entry had them (see BreakSplitContinuation's own
      // comment), attributed to this correction.
      for (const cont of continuations) {
        await client.query(
          `insert into time_entries
             (employee_id, device_id, entry_type, activity_id, idempotency_key, started_at, ended_at, source,
              greenhouse_row_id, carrier_id, density_type, density_count_per_row,
              created_by_employee_id, creation_reason)
           values ($1, $2, 'work', $3, gen_random_uuid(), $4, $5, 'manual', $6, $7, $8, $9, $10, $11)`,
          [
            employeeId,
            cont.deviceId,
            cont.activityId,
            cont.startedAt,
            cont.endedAt,
            cont.greenhouseRowId,
            cont.carrierId,
            cont.densityType,
            cont.densityCountPerRow,
            req.employee!.id,
            BREAK_CORRECTION_SPLIT_REASON,
          ]
        );
      }

      // The break's own row — exact administrator-entered times, never
      // rounded (auto_closed_at and whichever actual_* side actually
      // changed are cleared, same as before), so it now displays
      // "Corrected," not a stale "Rounded."
      await client.query(
        `update time_entries
         set started_at = $1, ended_at = $2, auto_closed_at = null,
             actual_started_at = case when $4 then null else actual_started_at end,
             actual_ended_at = case when $5 then null else actual_ended_at end
         where id = $3`,
        [newStart, newEnd, id, startChanged, endChanged]
      );
      if (startChanged) await auditInsert(id, "started_at", oldStart, newStart);
      if (endChanged) await auditInsert(id, "ended_at", oldEnd, newEnd);

      await client.query("commit");
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }

    res.json({ ok: true });
  })
);

// "This correction will shorten Winding & Pruning from 3:12 PM to 3:00 PM
// and remove 12 minutes from worked time." — one sentence per affected
// work entry, built from the exact same plan PATCH /breaks/:id would
// apply (computeBreakCorrectionPlan), inside a transaction that's ALWAYS
// rolled back (this never writes anything) so the modal's preview can
// never drift from what Save actually does. Locks the same rows the real
// PATCH would, briefly, purely to get a consistent read — never held past
// this request.
router.post(
  "/breaks/:id/correction-preview",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid break id" });
    const { startTime, endTime } = req.body as { startTime?: string; endTime?: string };

    const client = await pool.connect();
    try {
      await client.query("begin");
      const ownerPeek = await client.query(`select employee_id from time_entries where id = $1`, [id]);
      if (!ownerPeek.rows[0]) {
        await client.query("rollback");
        return res.status(404).json({ error: "Break not found" });
      }
      await lockEmployeeForManualEntry(client, ownerPeek.rows[0].employee_id);

      const planResult = await computeBreakCorrectionPlan(client, id, startTime, endTime);
      if (!planResult.ok) {
        await client.query("rollback");
        return res.status(planResult.status).json({ error: planResult.error });
      }

      // Activity names for every trimmed/deleted row (continuations
      // already carry activityId directly) — one extra read-only query,
      // never blocking on anything this transaction doesn't already hold.
      const affectedIds = [...planResult.trims.map((t) => t.id), ...planResult.deletions.map((d) => d.id)];
      const nameByEntryId = new Map<string, string>();
      if (affectedIds.length > 0) {
        const { rows } = await client.query(
          `select te.id, a.name from time_entries te join activities a on a.id = te.activity_id where te.id = any($1::uuid[])`,
          [affectedIds]
        );
        for (const r of rows) nameByEntryId.set(r.id, r.name);
      }
      const activityNameById = new Map<string, string>();
      if (planResult.continuations.length > 0) {
        const { rows } = await client.query(`select id, name from activities where id = any($1::uuid[])`, [
          [...new Set(planResult.continuations.map((c) => c.activityId))],
        ]);
        for (const r of rows) activityNameById.set(r.id, r.name);
      }

      // Minute precision (no seconds) — a natural-language preview
      // sentence, not the precise-to-the-second display elsewhere on the
      // page. Reuses formatTimeInAppTimezone's own APP_TIMEZONE default
      // implicitly by not overriding it.
      const fmt = (d: Date) =>
        new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: APP_TIMEZONE }).format(d);

      const messages: string[] = [];
      let workedSecondsRemoved = 0;
      for (const trim of planResult.trims) {
        const name = nameByEntryId.get(trim.id) ?? "this activity";
        const removedMinutes = Math.abs(trim.newValue.getTime() - trim.oldValue.getTime()) / 60000;
        workedSecondsRemoved += Math.abs(trim.newValue.getTime() - trim.oldValue.getTime()) / 1000;
        if (trim.field === "ended_at") {
          messages.push(
            `This correction will shorten ${name} from ${fmt(trim.oldValue)} to ${fmt(trim.newValue)} and remove ${Math.round(removedMinutes)} minutes from worked time.`
          );
        } else {
          messages.push(
            `This correction will move the start of ${name} from ${fmt(trim.oldValue)} to ${fmt(trim.newValue)} and remove ${Math.round(removedMinutes)} minutes from worked time.`
          );
        }
      }
      for (const cont of planResult.continuations) {
        // A continuation always accompanies exactly one trim on the same
        // original entry — its own duration is given back out of that
        // trim's naive delta above, so workedSecondsRemoved is corrected
        // here to reflect only the portion the break genuinely covers
        // (see this function's own header comment for the derivation).
        workedSecondsRemoved -= (cont.endedAt.getTime() - cont.startedAt.getTime()) / 1000;
        const name = activityNameById.get(cont.activityId) ?? "this activity";
        messages.push(`${name} will resume at ${fmt(cont.startedAt)} after the break, ending at ${fmt(cont.endedAt)}.`);
      }
      for (const del of planResult.deletions) {
        const name = nameByEntryId.get(del.id) ?? "this activity";
        const removedMinutes = (del.endedAt.getTime() - del.startedAt.getTime()) / 60000;
        workedSecondsRemoved += (del.endedAt.getTime() - del.startedAt.getTime()) / 1000;
        messages.push(
          `This correction will remove the entire ${name} entry from ${fmt(del.startedAt)} to ${fmt(del.endedAt)} (${Math.round(removedMinutes)} minutes) — it's fully covered by the corrected break.`
        );
      }

      const breakMillisDelta =
        planResult.newEnd.getTime() - planResult.newStart.getTime() - (planResult.oldEnd.getTime() - planResult.oldStart.getTime());

      await client.query("rollback");
      res.json({
        messages,
        workedMinutesRemoved: Math.round(workedSecondsRemoved / 60),
        breakMinutesDelta: Math.round(breakMillisDelta / 60000),
        trimCount: planResult.trims.length,
        deletionCount: planResult.deletions.length,
        splitCount: planResult.continuations.length,
      });
    } catch (err) {
      await client.query("rollback").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  })
);

// The deletion itself, shared by the single break Delete and the multi-row
// bulk delete below. Runs inside the caller's transaction, after the caller
// has taken lockEmployeeForManualEntry for the break's employee (the
// advisory lock always comes before any row lock). Re-reads the break and
// its neighbours itself, so nothing here trusts an earlier unlocked read.
// Returns a refusal instead of responding, so a bulk caller can roll the
// whole transaction back on the first break that can't be removed.
type BreakDeletionResult = { ok: true } | { ok: false; status: number; error: string };

async function applyBreakDeletion(
  client: PoolClient,
  opts: { breakId: string; actorId: string; reason: string }
): Promise<BreakDeletionResult> {
  const { breakId: id, actorId, reason } = opts;

  const peek = await client.query(
    `select employee_id, entry_type, started_at, ended_at, deleted_at,
            break_profile_item_id, to_char(scheduled_break_date, 'YYYY-MM-DD') as scheduled_break_date, source
     from time_entries where id = $1`,
    [id]
  );
  const peekRow = peek.rows[0];
  if (!peekRow || peekRow.deleted_at) {
    return { ok: false, status: 404, error: "Break not found" };
  }
  if (peekRow.entry_type !== "break") {
    return { ok: false, status: 409, error: "Only a break can be deleted here" };
  }
  if (peekRow.ended_at === null) {
    return { ok: false, status: 409, error: "An in-progress break cannot be deleted from this screen" };
  }

  // Subquery-based comparison, not a round-tripped Date parameter — see
  // the identical fix (and its rationale) in the PATCH handler above.
  const precedingPeek = await client.query(
    `select id, activity_id from time_entries
     where employee_id = $1 and entry_type = 'work' and deleted_at is null
       and ended_at = (select started_at from time_entries where id = $2)`,
    [peekRow.employee_id, id]
  );
  const followingPeek = await client.query(
    `select id, activity_id from time_entries
     where employee_id = $1 and entry_type = 'work' and deleted_at is null
       and started_at = (select ended_at from time_entries where id = $2)`,
    [peekRow.employee_id, id]
  );

  // Different activities on either side: never guess how to bridge the
  // gap — reject and ask the supervisor to correct the adjacent
  // activity's times (or delete one of them) first.
  if (
    precedingPeek.rows[0] &&
    followingPeek.rows[0] &&
    precedingPeek.rows[0].activity_id !== followingPeek.rows[0].activity_id
  ) {
    return {
      ok: false,
      status: 409,
      error:
        "This break sits between two different activities and can't be safely removed automatically. " +
        "Correct the adjacent activity's times first, or delete one of them, before removing this break.",
    };
  }

  // Chronological lock order (see the PATCH handler above for why).
  let preceding: { id: string } | null = null;
  if (precedingPeek.rows[0]) {
    const r = await client.query(`select id from time_entries where id = $1 and deleted_at is null for update`, [
      precedingPeek.rows[0].id,
    ]);
    preceding = r.rows[0] ?? null;
  }

  const targetRes = await client.query(
    `select id, employee_id, ended_at from time_entries
     where id = $1 and entry_type = 'break' and deleted_at is null for update`,
    [id]
  );
  const target = targetRes.rows[0];
  if (!target || target.ended_at === null) {
    return { ok: false, status: 409, error: "This break changed since it was loaded — please refresh and try again" };
  }

  let following: { id: string } | null = null;
  if (followingPeek.rows[0]) {
    const r = await client.query(`select id from time_entries where id = $1 and deleted_at is null for update`, [
      followingPeek.rows[0].id,
    ]);
    following = r.rows[0] ?? null;
  }

  // Reconnect only when both sides survived the lock and are still the
  // same activity — extend the preceding entry to meet the following
  // one exactly, the reverse of how reconcileEmployeeBreaks shrinks a
  // work entry to carve an auto-added break out of it. A break at the
  // start or end of the day (only one side, or neither) is just
  // deleted outright: there's nothing to reconnect, and — deliberately
  // — the single remaining neighbor's own boundary is left untouched
  // rather than guessed at (see report for this chosen behavior).
  if (preceding && following) {
    // Set via a subquery on the break's own id rather than passing
    // target.ended_at back in as a parameter, so preceding.ended_at
    // ends up bit-identical to the value following.started_at already
    // holds (same precision reasoning as the lookups above) instead of
    // a millisecond-truncated copy of it.
    await client.query(
      `update time_entries set ended_at = (select ended_at from time_entries where id = $1), auto_closed_at = null where id = $2`,
      [id, preceding.id]
    );
    await client.query(
      `insert into time_entry_corrections
         (time_entry_id, employee_id, changed_by_employee_id, field_name, old_value, new_value, reason)
       values ($1, $2, $3, 'ended_at', $4, $5, $6)`,
      [
        preceding.id,
        peekRow.employee_id,
        actorId,
        new Date(peekRow.started_at).toISOString(),
        new Date(target.ended_at).toISOString(),
        reason,
      ]
    );
  }

  await client.query(
    `update time_entries
     set deleted_at = now(), deleted_by_employee_id = $1, deletion_reason = $2
     where id = $3`,
    [actorId, reason, id]
  );
  await client.query(
    `insert into time_entry_deletions
       (employee_id, deleted_by_employee_id, deletion_type, affected_time_entry_ids, reason)
     values ($1, $2, 'break', $3, $4)`,
    [peekRow.employee_id, actorId, [id], reason]
  );

  // Suppress reconciliation from recreating this break on the next
  // status fetch or Inputs load — for ANY break tied to a scheduled
  // item, not just ones recorded with source='auto'. A manual break
  // that landed inside a fixed item's grace window (mobileTime.ts's
  // break/start) is tagged with the same break_profile_item_id/
  // scheduled_break_date, and the reconnect step just above can
  // re-merge the surrounding work entries back into a single span that
  // fully covers the scheduled window again — at which point
  // reconcileEmployeeBreaks would see that window as unaccounted-for
  // and re-add it (as a new 'auto' entry) unless suppressed here.
  // Freeform manual breaks (no break_profile_item_id at all) never
  // match reconciliation's schedule-driven checks in the first place,
  // so they correctly never need a row here.
  if (peekRow.break_profile_item_id && peekRow.scheduled_break_date) {
    await client.query(
      `insert into break_schedule_exceptions
         (employee_id, break_profile_item_id, scheduled_date, reason, created_by_employee_id)
       values ($1, $2, $3, $4, $5)
       on conflict (employee_id, break_profile_item_id, scheduled_date) do nothing`,
      [peekRow.employee_id, peekRow.break_profile_item_id, peekRow.scheduled_break_date, reason, actorId]
    );
  }

  return { ok: true };
}

router.post(
  "/breaks/:id/delete",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid break id" });

    const client = await pool.connect();
    try {
      await client.query("begin");
      // Unlocked peek purely to learn which employee to lock — the same
      // advisory employee lock every other Inputs mutation and phone sync
      // take before any row lock.
      const owner = await client.query(`select employee_id from time_entries where id = $1`, [id]);
      if (!owner.rows[0]) {
        await client.query("rollback");
        return res.status(404).json({ error: "Break not found" });
      }
      await lockEmployeeForManualEntry(client, owner.rows[0].employee_id);

      // No typed reason collected from the caller here — see
      // BREAK_DELETION_REASON's own comment above.
      const result = await applyBreakDeletion(client, { breakId: id, actorId: req.employee!.id, reason: BREAK_DELETION_REASON });
      if (!result.ok) {
        await client.query("rollback");
        return res.status(result.status).json({ error: result.error });
      }
      await client.query("commit");
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }

    res.json({ ok: true });
  })
);

// Deletes several selected breaks of one employee's day together — all or
// nothing, in one transaction. Body:
//   { employeeId, breaks: [{ id, startedAt, endedAt }] }
// startedAt/endedAt are the times the page showed when the supervisor
// selected the break; any break whose stored times no longer match (edited
// elsewhere, re-timed by phone sync) refuses the whole request, so nothing
// is ever deleted that wasn't exactly what was on screen.
//
// Everything is (re)checked inside the transaction, after the same
// per-employee advisory lock Inputs edits and phone sync take: ownership
// (every break belongs to employeeId), one calendar day, finished, still a
// break. Each break is then removed with the same applyBreakDeletion as the
// single Delete, earliest first — exactly as if deleted one at a time — and
// the first refusal (e.g. a break between two different activities) rolls
// back every earlier deletion in the request.
//
// Retry-safe: repeating a request that already committed (its response lost
// to a timeout, say) finds every break already deleted and answers 200 with
// deleted: 0 instead of an error, touching nothing.
const MAX_BULK_DELETE_BREAKS = 100;
router.post(
  "/breaks/bulk-delete",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const employeeId = req.body?.employeeId;
    const raw = req.body?.breaks;
    if (typeof employeeId !== "string" || !UUID_RE.test(employeeId)) {
      return res.status(400).json({ error: "employeeId is required" });
    }
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_BULK_DELETE_BREAKS) {
      return res.status(400).json({ error: `Between 1 and ${MAX_BULK_DELETE_BREAKS} breaks are required` });
    }
    const wellFormed = raw.every(
      (b: unknown) =>
        typeof b === "object" &&
        b !== null &&
        typeof (b as { id?: unknown }).id === "string" &&
        UUID_RE.test((b as { id: string }).id) &&
        typeof (b as { startedAt?: unknown }).startedAt === "string" &&
        !isNaN(Date.parse((b as { startedAt: string }).startedAt)) &&
        typeof (b as { endedAt?: unknown }).endedAt === "string" &&
        !isNaN(Date.parse((b as { endedAt: string }).endedAt))
    );
    if (!wellFormed) return res.status(400).json({ error: "One or more breaks are invalid" });
    const requested = raw as { id: string; startedAt: string; endedAt: string }[];
    const ids = requested.map((b) => b.id);
    if (new Set(ids).size !== ids.length) {
      return res.status(400).json({ error: "A break was selected more than once" });
    }

    const describe = (startedAt: Date, endedAt: Date | null) =>
      `The break at ${formatTimeInAppTimezone(startedAt)}${endedAt ? `–${formatTimeInAppTimezone(endedAt)}` : ""}`;

    const client = await pool.connect();
    let deleted = 0;
    try {
      await client.query("begin");
      await lockEmployeeForManualEntry(client, employeeId);

      const { rows } = await client.query(
        `select id, employee_id, entry_type, started_at, ended_at, deleted_at
         from time_entries where id = any($1::uuid[])
         order by started_at asc`,
        [ids]
      );
      const byId = new Map(rows.map((r) => [r.id as string, r]));
      const missing = requested.find((b) => !byId.has(b.id));
      if (missing) {
        await client.query("rollback");
        return res.status(404).json({ error: "One or more selected breaks no longer exist — please refresh and try again" });
      }
      if (rows.some((r) => r.employee_id !== employeeId)) {
        await client.query("rollback");
        return res.status(409).json({ error: "Every selected break must belong to the employee shown" });
      }
      if (rows.some((r) => r.entry_type !== "break")) {
        await client.query("rollback");
        return res.status(409).json({ error: "Only breaks can be deleted here" });
      }

      // A retry of a request that already committed: nothing left to do.
      if (rows.every((r) => r.deleted_at)) {
        await client.query("rollback");
        return res.json({ ok: true, deleted: 0, alreadyDeleted: true });
      }
      const goneAlready = rows.find((r) => r.deleted_at);
      if (goneAlready) {
        await client.query("rollback");
        return res.status(409).json({
          error: `${describe(goneAlready.started_at, goneAlready.ended_at)} was already deleted — please refresh and try again. Nothing was deleted.`,
        });
      }
      const open = rows.find((r) => r.ended_at === null);
      if (open) {
        await client.query("rollback");
        return res.status(409).json({
          error: `${describe(open.started_at, null)} is still in progress and can't be deleted from this screen. Nothing was deleted.`,
        });
      }
      const day = calendarDateInAppTimezone(new Date(rows[0].started_at));
      if (rows.some((r) => calendarDateInAppTimezone(new Date(r.started_at)) !== day)) {
        await client.query("rollback");
        return res.status(400).json({ error: "Selected breaks must all be on one day" });
      }
      const changed = rows.find((r) => {
        const sent = requested.find((b) => b.id === r.id)!;
        return (
          new Date(sent.startedAt).getTime() !== new Date(r.started_at).getTime() ||
          new Date(sent.endedAt).getTime() !== new Date(r.ended_at).getTime()
        );
      });
      if (changed) {
        await client.query("rollback");
        return res.status(409).json({
          error: `${describe(changed.started_at, changed.ended_at)} changed since it was loaded — please refresh and try again. Nothing was deleted.`,
        });
      }

      // Earliest first (rows is already ordered by started_at).
      for (const r of rows) {
        const result = await applyBreakDeletion(client, { breakId: r.id, actorId: req.employee!.id, reason: BREAK_DELETION_REASON });
        if (!result.ok) {
          await client.query("rollback");
          return res.status(result.status).json({
            error: `${describe(r.started_at, r.ended_at)}: ${result.error} Nothing was deleted.`,
          });
        }
        deleted++;
      }
      await client.query("commit");
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }

    res.json({ ok: true, deleted });
  })
);

// Breaks closed by a cut-off (the midnight cut-off, or the end-of-day
// backstop) that nobody has reviewed yet, newest first: the Inputs page's
// "Breaks to review" list. Productivity keeps the work that overlaps them
// until they are reviewed (lib/breakOverlap.ts); payroll uses them as
// recorded until an Inputs user corrects them (PATCH /breaks/:id). Read-only.
// Access is exactly Inputs access (EDIT_ROLES, the same as opening any
// employee's day in /daily and correcting a break): there is no separate
// review role, and Inputs has no per-employee scoping, so whoever can open
// a break record here can review it. If record-level rules are ever added
// to /daily and the break routes, apply them here too.
router.get(
  "/break-reviews",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (_req, res) => {
    const { rows } = await pool.query(
      `select te.id, te.employee_id, te.started_at, te.ended_at, te.auto_closed_at, te.is_paid,
              e.first_name, e.last_name, bpi.name as break_item_name,
              ${BREAK_REVIEWED_SQL("te")} as reviewed,
              coalesce((
                select sum(extract(epoch from least(coalesce(w.ended_at, now()), te.ended_at) - greatest(w.started_at, te.started_at)))
                from time_entries w
                where w.employee_id = te.employee_id and w.entry_type = 'work' and w.deleted_at is null
                  and w.started_at < te.ended_at and coalesce(w.ended_at, now()) > te.started_at
              ), 0)::float as overlapped_work_seconds
       from time_entries te
       join employees e on e.id = te.employee_id
       left join break_profile_items bpi on bpi.id = te.break_profile_item_id
       where te.entry_type = 'break' and te.deleted_at is null and te.ended_at is not null
         and (te.auto_closed_at is not null
              or to_char(te.ended_at at time zone $1, 'HH24:MI:SS.US') in ('00:00:00.000000', '23:59:59.000000'))
       order by te.started_at desc`,
      [APP_TIMEZONE]
    );
    const breaks = rows
      .filter((r) => breakNeedsReview(new Date(r.started_at), new Date(r.ended_at), r.auto_closed_at, r.reviewed))
      .map((r) => ({
        breakId: r.id,
        employeeId: r.employee_id,
        employeeName: `${r.first_name} ${r.last_name}`.trim(),
        date: calendarDateInAppTimezone(new Date(r.started_at)),
        startedAt: new Date(r.started_at).toISOString(),
        endedAt: new Date(r.ended_at).toISOString(),
        durationSeconds: Math.round((new Date(r.ended_at).getTime() - new Date(r.started_at).getTime()) / 1000),
        name: r.break_item_name ?? null,
        isPaid: r.is_paid ?? null,
        overlappedWorkSeconds: Math.max(0, Math.round(r.overlapped_work_seconds)),
      }));

    // Scheduled breaks flagged by scheduledBreaks.ts and not yet confirmed:
    // Auto breaks didn't add one although the employee worked during it, the
    // employee's own tap was shortened or recorded as an ordinary break, or
    // a delayed phone event contradicts an automatic break. Many have no
    // break record at all.
    const { rows: occ } = await pool.query(
      `select bo.id, bo.employee_id, to_char(bo.scheduled_date, 'YYYY-MM-DD') as date, bo.name, bo.scheduled_start,
              bo.scheduled_end, bo.is_paid, bo.review_reason, bo.review_detail, bo.review_flagged_at,
              e.first_name, e.last_name, b.started_at as break_started_at, b.ended_at as break_ended_at
       from break_occurrences bo
       join employees e on e.id = bo.employee_id
       left join time_entries b on b.id = bo.break_entry_id and b.deleted_at is null
       where bo.review_reason is not null and bo.review_confirmed_at is null
       order by bo.scheduled_start desc`
    );
    const occurrences = occ.map((r) => ({
      occurrenceId: r.id,
      employeeId: r.employee_id,
      employeeName: `${r.first_name} ${r.last_name}`.trim(),
      date: r.date,
      name: r.name ?? null,
      scheduledStart: new Date(r.scheduled_start).toISOString(),
      scheduledEnd: new Date(r.scheduled_end).toISOString(),
      isPaid: r.is_paid,
      reason: r.review_reason,
      message: describeOccurrenceReview({
        name: r.name,
        scheduledStart: r.scheduled_start,
        scheduledEnd: r.scheduled_end,
        reason: r.review_reason,
        detail: r.review_detail,
      }),
      flaggedAt: new Date(r.review_flagged_at).toISOString(),
      recordedBreak: r.break_started_at
        ? { startedAt: new Date(r.break_started_at).toISOString(), endedAt: r.break_ended_at ? new Date(r.break_ended_at).toISOString() : null }
        : null,
    }));
    res.json({ breaks, occurrences });
  })
);

// Confirms one flagged scheduled-break occurrence (GET /break-reviews,
// "occurrences"): records who checked it, when, and why. It changes no
// time entry: it never adds a break, moves a time or changes pay. An
// occurrence Auto breaks was still checking stops being checked, so a
// supervisor's "this is right" is never overridden by an automatic break.
// Same access as the rest of Breaks to review.
router.post(
  "/break-occurrences/:id/review",
  requireAuth,
  requireRole(...EDIT_ROLES),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid id" });
    const { confirmed, reason } = req.body as { confirmed?: unknown; reason?: unknown };
    if (confirmed !== true || !isValidReason(reason)) {
      return res.status(422).json({ error: `Confirm that you have checked this day and give a reason (at least ${MIN_REASON_LENGTH} characters)` });
    }
    const client = await pool.connect();
    try {
      await client.query("begin");
      const peek = await client.query(`select employee_id from break_occurrences where id = $1`, [id]);
      if (!peek.rows[0]) {
        await client.query("rollback");
        return res.status(404).json({ error: "Not found" });
      }
      await lockEmployeeForManualEntry(client, peek.rows[0].employee_id);
      const { rowCount } = await client.query(
        `update break_occurrences
         set review_confirmed_at = now(), review_confirmed_by_employee_id = $2, review_confirm_note = $3,
             last_check_reason = case when status in ('pending', 'reversed') then coalesce(last_check_reason, '') || ' (review confirmed)' else last_check_reason end,
             resolved_at = coalesce(resolved_at, now()),
             status = case when status in ('pending', 'reversed') then 'expired' else status end
         where id = $1 and review_reason is not null and review_confirmed_at is null`,
        [id, req.employee!.id, reason.trim()]
      );
      if (!rowCount) {
        await client.query("rollback");
        return res.status(409).json({ error: "This break has no open review (it may have just been reviewed)" });
      }
      await client.query("commit");
      res.json({ ok: true });
    } catch (err) {
      await client.query("rollback").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  })
);

export default router;

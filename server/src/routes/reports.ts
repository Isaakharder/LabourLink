import { Router } from "express";
import { pool } from "../db";
import { asyncHandler } from "../lib/asyncHandler";
import { requireAuth, requireRole } from "../middleware/auth";
import { getActivityDensityAudit, getActivityReportData, getPayrollReportData } from "../lib/reportQueries";
import { getReportScaleProductivity } from "../lib/reportScaleProductivity";

const router = Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Matches the app's existing desktop role convention: Administrator/Manager
// can already view Greenhouse (App.tsx) and edit Inputs (EDIT_ROLES there
// also includes Supervisor, but reports carry no per-employee correction
// workflow, so Supervisor is left out here — nothing in the brief asks for
// it, and it's easy to add later if that changes).
const VIEW_ROLES = ["Administrator", "Manager"];
const MANAGE_ROLES = ["Administrator"];

// Rows, Total Hours (this Job's own work time), Paid Hours (the whole day's
// paid time, every Job, exactly as Payroll calculates it), Stems/Hr,
// Plants/Hr (row-count speed) and Kg/Hr (LabourLink Scale, see
// lib/reportScaleProductivity.ts). Must match web/src/lib/reportTypes.ts.
const REPORT_METRIC_CHOICES = ["rows", "totalHours", "paidHours", "stemsPerHour", "kgPerHour", "plantsPerHour"] as const;

const ACTIVITY_METRICS = [
  "employee",
  "activity",
  "speed",
  "speedUnit",
  "paidTime",
  "workTime",
  "breakTime",
  "rows",
  "rowsCompleted",
  "quantityWorked",
  "startTime",
  "endTime",
  // Renamed from "totalHours" — see web/src/lib/reportTypes.ts's identical
  // rename comment. Must stay in sync with that file's ACTIVITY_METRICS.
  "activityHours",
  "averageSpeed",
  // Whole-shift, every activity combined — weekly-totals-only, never a
  // daily metric. See web/src/lib/reportTypes.ts's identical entry; must
  // stay in sync with that file's ACTIVITY_METRICS.
  "employeePaidTime",
  "date",
  // The simplified Job Report choices (web/src/lib/reportTypes.ts's
  // REPORT_METRIC_CHOICES). The keys above stay accepted so reports saved
  // with them keep loading; the web app maps them onto these.
  ...REPORT_METRIC_CHOICES,
] as const;

// Activity reports no longer use the flat ACTIVITY_METRICS checkbox list
// above for their own configuration (Payroll still does) — they save a
// "daily metric" (single) plus "weekly totals" (one or more) instead. These
// two lists mirror web/src/lib/reportTypes.ts's
// DAILY_METRIC_ELIGIBLE_ACTIVITY_METRICS / WEEKLY_TOTAL_ELIGIBLE_ACTIVITY_METRICS
// exactly — keep both pairs in sync if either changes.
const ACTIVITY_DAILY_METRIC_ELIGIBLE = [
  "workTime",
  "breakTime",
  "paidTime",
  "activityHours",
  "rows",
  "rowsCompleted",
  "quantityWorked",
  "averageSpeed",
  ...REPORT_METRIC_CHOICES,
] as const;

const ACTIVITY_WEEKLY_TOTAL_ELIGIBLE = [...ACTIVITY_DAILY_METRIC_ELIGIBLE, "employeePaidTime"] as const;

const PAYROLL_METRICS = [
  "employee",
  "date",
  "workStart",
  "workEnd",
  "paidTime",
  "workTime",
  "breakTime",
  "unpaidTime",
  "totalHours",
  "daysWorked",
  "activityBreakdown",
  "weeklyTotals",
] as const;

function trimOrNull(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length ? t : null;
}

function isValidDate(v: unknown): v is string {
  return typeof v === "string" && DATE_RE.test(v) && !isNaN(Date.parse(v));
}

// Validates a JSON body array of employee ids (POST/PATCH) — the
// employee-select dropdown always sends a real JSON array, never a
// comma-separated string.
function parseEmployeeIdsArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids = [...new Set(value)];
  if (!ids.every((id): id is string => typeof id === "string" && UUID_RE.test(id))) return null;
  return ids as string[];
}

interface EmployeeSelectionInput {
  employeeSelectionMode?: unknown;
  employeeIds?: unknown;
}

// Validates a {employeeSelectionMode, employeeIds} pair as a unit — both
// fields are only ever written together (see POST/PATCH below), so a
// 'selected' mode can never be persisted without its own valid, non-empty,
// real-employee id list, and an 'all' mode never carries a stale list. Every
// id is checked against the employees table here — this app has no
// multi-tenant organization concept (see 001_initial_schema.sql; every
// employee belongs to the single org this deployment runs), so "belongs to
// the report's organization" is enforced as "is a real employee id in this
// system", which is the closest meaningful equivalent and is what rejects a
// foreign/garbage id.
async function resolveEmployeeSelection(
  input: EmployeeSelectionInput
): Promise<{ mode: "all" | "selected"; ids: string[] } | { error: string }> {
  const mode = input.employeeSelectionMode;
  if (mode !== "all" && mode !== "selected") {
    return { error: "employeeSelectionMode must be 'all' or 'selected'" };
  }
  if (mode === "all") {
    return { mode: "all", ids: [] };
  }
  const ids = parseEmployeeIdsArray(input.employeeIds);
  if (!ids) return { error: "employeeIds must be an array of valid employee ids" };
  if (ids.length === 0) return { error: "At least one employee must be selected" };

  const { rows } = await pool.query("select id from employees where id = any($1::uuid[])", [ids]);
  if (rows.length !== ids.length) {
    return { error: "One or more selected employees could not be found" };
  }
  return { mode: "selected", ids };
}

function validateMetrics(reportType: "activity" | "payroll", metrics: unknown): string[] | null {
  if (!Array.isArray(metrics) || metrics.length === 0) return null;
  const allowed = reportType === "activity" ? ACTIVITY_METRICS : PAYROLL_METRICS;
  const deduped = [...new Set(metrics)];
  if (!deduped.every((m) => typeof m === "string" && (allowed as readonly string[]).includes(m))) return null;
  return deduped as string[];
}

function validateDailyMetric(dailyMetric: unknown): string | null {
  if (typeof dailyMetric !== "string") return null;
  return (ACTIVITY_DAILY_METRIC_ELIGIBLE as readonly string[]).includes(dailyMetric) ? dailyMetric : null;
}

function validateWeeklyTotals(weeklyTotals: unknown): string[] | null {
  if (!Array.isArray(weeklyTotals) || weeklyTotals.length === 0) return null;
  const deduped = [...new Set(weeklyTotals)];
  if (!deduped.every((m) => typeof m === "string" && (ACTIVITY_WEEKLY_TOTAL_ELIGIBLE as readonly string[]).includes(m))) return null;
  return deduped as string[];
}

function serializeSummary(row: {
  id: string;
  name: string;
  report_type: string;
  activity_id: string | null;
  activity_name: string | null;
  updated_at: string;
}) {
  return {
    id: row.id,
    name: row.name,
    reportType: row.report_type,
    activity: row.activity_id ? { id: row.activity_id, name: row.activity_name } : null,
    updatedAt: row.updated_at,
  };
}

router.get(
  "/",
  requireAuth,
  requireRole(...VIEW_ROLES),
  asyncHandler(async (_req, res) => {
    const { rows } = await pool.query(
      `select sr.id, sr.name, sr.report_type, sr.activity_id, a.name as activity_name, sr.updated_at
       from saved_reports sr
       left join activities a on a.id = sr.activity_id
       order by lower(sr.name), sr.created_at, sr.id`
    );
    res.json({ reports: rows.map(serializeSummary) });
  })
);

router.get(
  "/:id",
  requireAuth,
  requireRole(...VIEW_ROLES),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid report id" });

    const { rows } = await pool.query(
      `select sr.id, sr.name, sr.report_type, sr.activity_id, a.name as activity_name,
              sr.configuration, sr.employee_selection_mode, sr.employee_ids, sr.created_at, sr.updated_at
       from saved_reports sr
       left join activities a on a.id = sr.activity_id
       where sr.id = $1`,
      [id]
    );
    const row = rows[0];
    if (!row) return res.status(404).json({ error: "Report not found" });

    res.json({
      report: {
        id: row.id,
        name: row.name,
        reportType: row.report_type,
        activity: row.activity_id ? { id: row.activity_id, name: row.activity_name } : null,
        configuration: row.configuration,
        employeeSelectionMode: row.employee_selection_mode,
        employeeIds: row.employee_ids,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
    });
  })
);

router.post(
  "/",
  requireAuth,
  requireRole(...MANAGE_ROLES),
  asyncHandler(async (req, res) => {
    const { name, reportType, activityId, metrics, dailyMetric, weeklyTotals, employeeSelectionMode, employeeIds } = req.body as {
      name?: string;
      reportType?: string;
      activityId?: string | null;
      metrics?: unknown;
      dailyMetric?: unknown;
      weeklyTotals?: unknown;
      employeeSelectionMode?: unknown;
      employeeIds?: unknown;
    };

    const trimmedName = trimOrNull(name);
    const errors: Record<string, string> = {};
    if (!trimmedName) errors.name = "Report name is required";
    if (reportType !== "activity" && reportType !== "payroll") {
      errors.reportType = "Report type must be Activity or Payroll";
    }
    let resolvedActivityId: string | null = null;
    if (reportType === "activity") {
      if (!activityId || !UUID_RE.test(activityId)) {
        errors.activityId = "An activity is required for an Activity Report";
      } else {
        resolvedActivityId = activityId;
      }
    }

    // Activity reports save {dailyMetric, weeklyTotals} instead of the flat
    // {metrics} list Payroll still uses — see ACTIVITY_DAILY_METRIC_ELIGIBLE/
    // ACTIVITY_WEEKLY_TOTAL_ELIGIBLE's own comment.
    let validMetrics: string[] | null = null;
    let validDailyMetric: string | null = null;
    let validWeeklyTotals: string[] | null = null;
    if (reportType === "payroll") {
      validMetrics = validateMetrics("payroll", metrics);
      if (!validMetrics) errors.metrics = "At least one valid metric must be selected";
    } else if (reportType === "activity") {
      validDailyMetric = validateDailyMetric(dailyMetric);
      if (!validDailyMetric) errors.dailyMetric = "A valid daily metric must be selected";
      validWeeklyTotals = validateWeeklyTotals(weeklyTotals);
      if (!validWeeklyTotals) errors.weeklyTotals = "At least one valid weekly total must be selected";
    }

    if (Object.keys(errors).length > 0) {
      return res.status(400).json({ error: "Invalid report", errors });
    }

    // Every new report defaults to "all" employees unless the caller
    // explicitly requests otherwise — matches the column default new
    // report rows would get anyway (046_saved_reports_employee_selection.sql),
    // made explicit here so a caller that DOES send a selection at create
    // time gets it validated the same way PATCH does.
    const employeeSelection =
      employeeSelectionMode !== undefined || employeeIds !== undefined
        ? await resolveEmployeeSelection({ employeeSelectionMode, employeeIds })
        : ({ mode: "all" as const, ids: [] as string[] });
    if ("error" in employeeSelection) {
      return res.status(400).json({ error: "Invalid report", errors: { employeeIds: employeeSelection.error } });
    }

    if (resolvedActivityId) {
      const activityCheck = await pool.query("select id from activities where id = $1", [resolvedActivityId]);
      if (!activityCheck.rows[0]) {
        return res.status(400).json({ error: "Invalid report", errors: { activityId: "Activity not found" } });
      }
    }

    const configuration =
      reportType === "activity" ? { dailyMetric: validDailyMetric, weeklyTotals: validWeeklyTotals } : { metrics: validMetrics };

    const { rows } = await pool.query(
      `insert into saved_reports (name, report_type, activity_id, configuration, employee_selection_mode, employee_ids, created_by)
       values ($1, $2, $3, $4, $5, $6, $7)
       returning id`,
      [
        trimmedName,
        reportType,
        resolvedActivityId,
        JSON.stringify(configuration),
        employeeSelection.mode,
        employeeSelection.ids,
        req.employee!.id,
      ]
    );
    res.status(201).json({ id: rows[0].id });
  })
);

router.patch(
  "/:id",
  requireAuth,
  requireRole(...MANAGE_ROLES),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid report id" });

    const existingRes = await pool.query("select report_type, configuration from saved_reports where id = $1", [id]);
    const existing = existingRes.rows[0];
    if (!existing) return res.status(404).json({ error: "Report not found" });

    const { name, activityId, metrics, dailyMetric, weeklyTotals, lastDateRange, employeeSelectionMode, employeeIds } = req.body as {
      name?: string;
      activityId?: string | null;
      metrics?: unknown;
      dailyMetric?: unknown;
      weeklyTotals?: unknown;
      lastDateRange?: { start?: string; end?: string } | null;
      employeeSelectionMode?: unknown;
      employeeIds?: unknown;
    };

    const updates: string[] = [];
    const params: unknown[] = [];

    if (name !== undefined) {
      const trimmedName = trimOrNull(name);
      if (!trimmedName) return res.status(400).json({ error: "Invalid report", errors: { name: "Report name is required" } });
      params.push(trimmedName);
      updates.push(`name = $${params.length}`);
    }

    if (existing.report_type === "activity" && activityId !== undefined) {
      if (!activityId || !UUID_RE.test(activityId)) {
        return res.status(400).json({ error: "Invalid report", errors: { activityId: "A valid activity is required" } });
      }
      const activityCheck = await pool.query("select id from activities where id = $1", [activityId]);
      if (!activityCheck.rows[0]) {
        return res.status(400).json({ error: "Invalid report", errors: { activityId: "Activity not found" } });
      }
      params.push(activityId);
      updates.push(`activity_id = $${params.length}`);
    }

    let nextConfiguration = existing.configuration as {
      metrics?: string[];
      dailyMetric?: string;
      weeklyTotals?: string[];
      lastDateRange?: { start: string; end: string };
    };
    let configurationChanged = false;

    if (existing.report_type === "payroll" && metrics !== undefined) {
      const validMetrics = validateMetrics("payroll", metrics);
      if (!validMetrics) {
        return res.status(400).json({ error: "Invalid report", errors: { metrics: "At least one valid metric must be selected" } });
      }
      nextConfiguration = { ...nextConfiguration, metrics: validMetrics };
      configurationChanged = true;
    }
    // Activity reports save {dailyMetric, weeklyTotals} instead of {metrics}
    // — see ACTIVITY_DAILY_METRIC_ELIGIBLE/ACTIVITY_WEEKLY_TOTAL_ELIGIBLE's
    // own comment. Each field is independently patchable (e.g. changing just
    // the weekly totals without touching the daily metric).
    if (existing.report_type === "activity" && dailyMetric !== undefined) {
      const validDailyMetric = validateDailyMetric(dailyMetric);
      if (!validDailyMetric) {
        return res.status(400).json({ error: "Invalid report", errors: { dailyMetric: "A valid daily metric must be selected" } });
      }
      nextConfiguration = { ...nextConfiguration, dailyMetric: validDailyMetric };
      configurationChanged = true;
    }
    if (existing.report_type === "activity" && weeklyTotals !== undefined) {
      const validWeeklyTotals = validateWeeklyTotals(weeklyTotals);
      if (!validWeeklyTotals) {
        return res
          .status(400)
          .json({ error: "Invalid report", errors: { weeklyTotals: "At least one valid weekly total must be selected" } });
      }
      nextConfiguration = { ...nextConfiguration, weeklyTotals: validWeeklyTotals };
      configurationChanged = true;
    }
    if (lastDateRange !== undefined) {
      if (lastDateRange === null) {
        const { lastDateRange: _drop, ...rest } = nextConfiguration;
        void _drop;
        nextConfiguration = rest;
      } else if (isValidDate(lastDateRange.start) && isValidDate(lastDateRange.end)) {
        nextConfiguration = { ...nextConfiguration, lastDateRange: { start: lastDateRange.start, end: lastDateRange.end } };
      } else {
        return res.status(400).json({ error: "Invalid report", errors: { lastDateRange: "A valid start and end date are required" } });
      }
      configurationChanged = true;
    }
    if (configurationChanged) {
      params.push(JSON.stringify(nextConfiguration));
      updates.push(`configuration = $${params.length}`);
    }

    // Written together as a pair, never independently — a lone
    // employeeIds with no mode (or vice versa) is a client bug, not a
    // partial update to accept; see resolveEmployeeSelection's comment.
    if (employeeSelectionMode !== undefined || employeeIds !== undefined) {
      const employeeSelection = await resolveEmployeeSelection({ employeeSelectionMode, employeeIds });
      if ("error" in employeeSelection) {
        return res.status(400).json({ error: "Invalid report", errors: { employeeIds: employeeSelection.error } });
      }
      params.push(employeeSelection.mode);
      updates.push(`employee_selection_mode = $${params.length}`);
      params.push(employeeSelection.ids);
      updates.push(`employee_ids = $${params.length}`);
    }

    if (updates.length === 0) return res.json({ ok: true });

    updates.push(`updated_at = now()`);
    params.push(id);
    await pool.query(`update saved_reports set ${updates.join(", ")} where id = $${params.length}`, params);

    res.json({ ok: true });
  })
);

router.delete(
  "/:id",
  requireAuth,
  requireRole(...MANAGE_ROLES),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid report id" });

    const { rowCount } = await pool.query("delete from saved_reports where id = $1", [id]);
    if (!rowCount) return res.status(404).json({ error: "Report not found" });
    res.status(204).send();
  })
);

router.get(
  "/:id/data",
  requireAuth,
  requireRole(...VIEW_ROLES),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid report id" });

    const { start, end } = req.query as { start?: string; end?: string };
    if (!isValidDate(start) || !isValidDate(end)) {
      return res.status(400).json({ error: "A valid start and end date (YYYY-MM-DD) are required" });
    }
    if (start > end) {
      return res.status(400).json({ error: "start must not be after end" });
    }

    const reportRes = await pool.query(
      "select report_type, activity_id, employee_selection_mode, employee_ids from saved_reports where id = $1",
      [id]
    );
    const report = reportRes.rows[0];
    if (!report) return res.status(404).json({ error: "Report not found" });

    // The employee filter always comes from THIS report's own saved
    // definition, never from the request — a client-supplied employeeIds
    // query param was the pre-persistence design (component state only,
    // reset on every page load) and is deliberately no longer accepted
    // here: trusting a client-sent id list would let a request for one
    // report's data apply a different report's (or an arbitrary) selection,
    // and would let screen/print/CSV/PDF silently disagree with what's
    // actually saved. This is also what makes screen, print, CSV, and PDF
    // export automatically consistent — they all fetch from this same
    // endpoint, so there is exactly one place employee filtering happens.
    const employeeIdsFilter = report.employee_selection_mode === "selected" ? (report.employee_ids as string[]) : undefined;

    if (report.report_type === "activity") {
      const data = await getActivityReportData(report.activity_id, start, end, { employeeIds: employeeIdsFilter });
      if (!data) return res.status(404).json({ error: "The activity this report was saved with no longer exists" });
      // Which per-hour choices apply to this Job: its productivity metric,
      // and whether its row counts are stems or plants (its density source,
      // else the counts recorded on its time entries).
      const { rows: jobRows } = await pool.query(
        `select a.productivity_metric, a.density_source,
                array(select distinct te.density_type from time_entries te
                      where te.activity_id = a.id and te.entry_type = 'work' and te.deleted_at is null
                        and te.density_type is not null) as density_types
         from activities a where a.id = $1`,
        [report.activity_id]
      );
      const job = jobRows[0];
      const quantityUnits = [...new Set<string>(job.density_source ? [job.density_source] : job.density_types ?? [])].sort();
      const scaleProductivity =
        job.productivity_metric === "scale_kg"
          ? await getReportScaleProductivity(report.activity_id, start, end, employeeIdsFilter)
          : null;
      return res.json({
        data: { ...data, activity: { ...data.activity, productivityMetric: job.productivity_metric, quantityUnits }, scaleProductivity },
      });
    }

    const data = await getPayrollReportData(start, end, { employeeIds: employeeIdsFilter });
    res.json({ data });
  })
);

// Read-only production audit: for one employee's density-tracked work on
// one activity across a date range, shows every raw work segment's own
// completion-grouping/ambiguity verdict and whether it's actually included
// in that same activity's report totals — a debugging tool for "why doesn't
// this quantity show up", not part of the report itself. Re-derives its
// answer from the exact same rules getActivityReportData's Average Speed
// uses (see getActivityDensityAudit's own comment) rather than a second,
// possibly-drifting calculation. Independent of any saved report — scoped
// directly by activityId/employeeId/date range, not a report id, since an
// admin investigating a discrepancy may not have (or want to create) a
// saved report for the activity in question.
router.get(
  "/audit/density-attribution",
  requireAuth,
  requireRole(...VIEW_ROLES),
  asyncHandler(async (req, res) => {
    const { activityId, employeeId, start, end } = req.query as {
      activityId?: string;
      employeeId?: string;
      start?: string;
      end?: string;
    };
    if (!activityId || !UUID_RE.test(activityId)) return res.status(400).json({ error: "A valid activityId is required" });
    if (!employeeId || !UUID_RE.test(employeeId)) return res.status(400).json({ error: "A valid employeeId is required" });
    if (!isValidDate(start) || !isValidDate(end)) {
      return res.status(400).json({ error: "A valid start and end date (YYYY-MM-DD) are required" });
    }
    if (start > end) {
      return res.status(400).json({ error: "start must not be after end" });
    }

    const activityCheck = await pool.query("select id, name from activities where id = $1", [activityId]);
    if (!activityCheck.rows[0]) return res.status(404).json({ error: "Activity not found" });
    const employeeCheck = await pool.query("select id, first_name, last_name from employees where id = $1", [employeeId]);
    if (!employeeCheck.rows[0]) return res.status(404).json({ error: "Employee not found" });

    const segments = await getActivityDensityAudit(activityId, employeeId, start, end);
    res.json({
      activity: { id: activityCheck.rows[0].id, name: activityCheck.rows[0].name },
      employee: { id: employeeCheck.rows[0].id, firstName: employeeCheck.rows[0].first_name, lastName: employeeCheck.rows[0].last_name },
      segments,
    });
  })
);

export default router;

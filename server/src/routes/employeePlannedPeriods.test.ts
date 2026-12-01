// Planned employment / permit periods (080) through the real routers over
// real HTTP against the real database: several plans per employee, editing
// and removing the right one, the Directory and the Employment Timeline
// reading and writing the same records, validation (missing, impossible,
// reversed and duplicate dates; leap years), overlaps kept as entered,
// stale and concurrent edits refused, permissions, inactive employees with
// a plan on the timeline, and that saving plans changes nothing else.
//
// Run with: npm run test:employee-planned-periods
import "dotenv/config";
import express, { NextFunction, Request, Response } from "express";
import cookieParser from "cookie-parser";
import { AddressInfo } from "net";
import { pool } from "../db";
import { signSession } from "../middleware/auth";
import { addDaysToDateStr, calendarDateInAppTimezone } from "../lib/timezone";
import employeesRouter from "./employees";
import employmentPeriodsRouter from "./employmentPeriods";

let pass = 0;
let fail = 0;
function check(condition: boolean, label: string, extra?: unknown) {
  if (condition) pass++;
  else {
    fail++;
    console.error(`FAIL: ${label}`, extra !== undefined ? JSON.stringify(extra) : "");
  }
}

const RUN_ID = Date.now();

async function main() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/employees", employeesRouter);
  app.use("/api/employment-periods", employmentPeriodsRouter);
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ error: "Internal server error", detail: String(err) });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function call(method: string, p: string, token?: string, body?: unknown): Promise<{ status: number; body: any }> {
    const res = await fetch(`${BASE}${p}`, {
      method,
      headers: { "Content-Type": "application/json", ...(token ? { Cookie: `labourlink_session=${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  const employeeIds: string[] = [];
  let activityId: string | null = null;
  const today = calendarDateInAppTimezone(new Date());

  try {
    const teamRoleId = (await pool.query(`select id from team_roles where name = 'Team Member'`)).rows[0].id;
    const roleId = async (name: string) => (await pool.query(`select id from security_roles where name = $1`, [name])).rows[0].id;
    async function makeEmployee(label: string, role: string, start: string, permit: string | null, active = true) {
      const id = (
        await pool.query(
          `insert into employees (first_name, last_name, security_role_id, team_role_id, is_active, start_date, work_permit_expiry_date,
                                  work_permit_notify_lead_months, nationality)
           values ($1, 'QA Planned', $2, $3, $4, $5, $6, case when $6::date is null then null else 6 end, 'Mexican') returning id`,
          [`${label} ${RUN_ID}`, await roleId(role), teamRoleId, active, start, permit]
        )
      ).rows[0].id as string;
      employeeIds.push(id);
      return id;
    }
    const adminId = await makeEmployee("Admin", "Administrator", "2020-01-01", null);
    const admin = signSession({ id: adminId, firstName: "QA", lastName: "Admin", securityRole: "Administrator", teamRole: "Team Member" });
    const managerId = await makeEmployee("Manager", "Manager", "2020-01-01", null);
    const manager = signSession({ id: managerId, firstName: "QA", lastName: "Manager", securityRole: "Manager", teamRole: "Team Member" });
    const workerId = await makeEmployee("Worker", "Employee", "2020-01-01", null);
    const worker = signSession({ id: workerId, firstName: "QA", lastName: "Worker", securityRole: "Employee", teamRole: "Team Member" });

    const ana = await makeEmployee("Ana", "Employee", "2026-04-06", "2026-11-28");
    const ben = await makeEmployee("Ben", "Employee", "2026-03-02", "2027-03-01");

    const patch = (id: string, body: unknown, token = admin) => call("PATCH", `/api/employees/${id}`, token, body);
    const detail = async (id: string) => (await call("GET", `/api/employees/${id}`, admin)).body.employee;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const timeline = async (token = admin, qs = ""): Promise<any[]> => (await call("GET", `/api/employment-periods${qs}`, token)).body.employees;
    const timelineRow = async (id: string, token = admin) => (await timeline(token)).find((e) => e.id === id);
    const plans = async (id: string) =>
      (await pool.query(
        `select id, to_char(start_date, 'YYYY-MM-DD') as s, to_char(end_date, 'YYYY-MM-DD') as e, version from employee_planned_periods
         where employee_id = $1 order by start_date, end_date`,
        [id]
      )).rows;

    // ---------------------------------------------------------------
    // 1) Validation (nothing saved on any refusal).
    // ---------------------------------------------------------------
    const v0 = (await detail(ana)).plannedPeriodsVersion;
    check(typeof v0 === "string" && (await detail(ana)).plannedPeriods.length === 0, "1) a new employee has no plans and a version token", await detail(ana));
    const bad: [string, unknown, string, RegExp][] = [
      ["a missing start", [{ endDate: "2027-11-30" }], "plannedPeriods.0.startDate", /Enter the Planned Start Date/],
      ["a missing end", [{ startDate: "2027-04-05", endDate: "" }], "plannedPeriods.0.endDate", /Enter the Planned End Date/],
      ["an impossible date", [{ startDate: "2027-02-30", endDate: "2027-03-05" }], "plannedPeriods.0.startDate", /real date/],
      ["29 February in a non-leap year", [{ startDate: "2027-02-29", endDate: "2027-03-05" }], "plannedPeriods.0.startDate", /real date/],
      ["a non-ISO date", [{ startDate: "04/05/2027", endDate: "2027-11-30" }], "plannedPeriods.0.startDate", /real date/],
      ["end before start", [{ startDate: "2027-11-30", endDate: "2027-04-05" }], "plannedPeriods.0.endDate", /can't be before the Planned Start Date/],
      ["a duplicate", [{ startDate: "2027-04-05", endDate: "2027-11-30" }, { startDate: "2027-04-05", endDate: "2027-11-30" }], "plannedPeriods.1.startDate", /Same dates as planned period 1/],
      ["not a list", { startDate: "2027-04-05" }, "plannedPeriods", /must be a list/],
      ["too many", Array.from({ length: 21 }, (_, i) => ({ startDate: `2030-01-${String(i + 1).padStart(2, "0")}`, endDate: "2030-02-01" })), "plannedPeriods", /at most 20/],
      ["an unknown id format", [{ id: "nope", startDate: "2027-04-05", endDate: "2027-11-30" }], "plannedPeriods.0", /Invalid planned period/],
    ];
    for (const [label, list, field, message] of bad) {
      const r = await patch(ana, { plannedPeriods: list, plannedPeriodsVersion: v0 });
      check(r.status === 400 && message.test(r.body?.errors?.[field] ?? ""), `1) rejects ${label}`, r.body);
    }
    const noVersion = await patch(ana, { plannedPeriods: [{ startDate: "2027-04-05", endDate: "2027-11-30" }] });
    check(noVersion.status === 400 && /plannedPeriodsVersion/.test(noVersion.body?.errors?.plannedPeriods ?? ""), "1) an edit without the loaded version is refused", noVersion.body);
    check((await plans(ana)).length === 0, "1) ...and nothing was saved");

    // ---------------------------------------------------------------
    // 2) Several plans; overlaps (with each other and with the current
    //    employment) kept exactly as entered; leap day accepted.
    // ---------------------------------------------------------------
    const saved = await patch(ana, {
      plannedPeriods: [
        { startDate: "2028-02-29", endDate: "2028-11-30" },
        { startDate: "2026-11-15", endDate: "2027-11-30" }, // overlaps the confirmed period (renewal)
        { startDate: "2027-10-01", endDate: "2028-03-15" }, // overlaps both other plans
      ],
      plannedPeriodsVersion: v0,
    });
    check(saved.status === 200, "2) three plans save, including 29 Feb 2028 and overlaps", saved.body);
    const p2 = await plans(ana);
    check(
      JSON.stringify(p2.map((p) => [p.s, p.e])) === JSON.stringify([["2026-11-15", "2027-11-30"], ["2027-10-01", "2028-03-15"], ["2028-02-29", "2028-11-30"]]),
      "2) stored exactly as entered (not merged or moved), in start order",
      p2
    );
    check(
      JSON.stringify(saved.body.employee.plannedPeriods.map((p: { startDate: string }) => p.startDate)) === JSON.stringify(["2026-11-15", "2027-10-01", "2028-02-29"]),
      "2) the save's response carries the plans in start order",
      saved.body.employee.plannedPeriods
    );
    const anaRow = await detail(ana);
    check(anaRow.startDate === "2026-04-06" && anaRow.workPermitExpiryDate === "2026-11-28" && anaRow.employmentEndDate === null, "2) confirmed dates untouched", anaRow);
    check(anaRow.plannedPeriodsVersion !== v0, "2) the version token changed");

    // ---------------------------------------------------------------
    // 3) One set of records: Directory <-> Timeline.
    // ---------------------------------------------------------------
    const tl3 = await timelineRow(ana);
    check(JSON.stringify(tl3.plannedPeriods) === JSON.stringify(anaRow.plannedPeriods), "3) the timeline shows the same plans as the Directory", { tl: tl3.plannedPeriods, dir: anaRow.plannedPeriods });
    check(tl3.plannedPeriodsVersion === anaRow.plannedPeriodsVersion, "3) ...with the same version token");
    check(tl3.statuses.includes("planned") && tl3.plannedOnly === false, "3) status 'planned' added; still a confirmed row", tl3.statuses);
    // Edit from the timeline editor (it also sends the confirmed dates).
    const [a1, a2, a3] = anaRow.plannedPeriods;
    const fromTimeline = await patch(ana, {
      startDate: "2026-04-06",
      workPermitExpiryDate: "2026-11-28",
      employmentEndDate: null,
      vacationStartDate: null,
      vacationEndDate: null,
      plannedPeriods: [a1, { ...a2, endDate: "2028-01-31" }, a3],
      plannedPeriodsVersion: tl3.plannedPeriodsVersion,
    });
    check(fromTimeline.status === 200, "3) a timeline edit saves", fromTimeline.body);
    const dir3 = await detail(ana);
    check(dir3.plannedPeriods.find((p: { id: string }) => p.id === a2.id)?.endDate === "2028-01-31", "3) ...and shows in the Directory", dir3.plannedPeriods);

    // ---------------------------------------------------------------
    // 4) Editing / removing the right plan only.
    // ---------------------------------------------------------------
    const before4 = await plans(ana);
    const byId = (rows: { id: string }[], id: string) => rows.find((r) => r.id === id) as { id: string; s: string; e: string; version: number } | undefined;
    check(byId(before4, a2.id)?.version === 2 && byId(before4, a1.id)?.version === 1 && byId(before4, a3.id)?.version === 1, "4) only the edited plan's version moved", before4);
    const removeFirst = await patch(ana, { plannedPeriods: [{ ...a2, endDate: "2028-01-31" }, a3], plannedPeriodsVersion: dir3.plannedPeriodsVersion });
    check(removeFirst.status === 200, "4) removing one plan saves", removeFirst.body);
    const after4 = await plans(ana);
    check(after4.length === 2 && !byId(after4, a1.id) && byId(after4, a2.id)?.e === "2028-01-31" && byId(after4, a3.id)?.s === "2028-02-29", "4) exactly that plan was removed; the others kept their ids and dates", after4);
    // Swap the dates of two kept plans in one save (would collide midway).
    const v4 = (await detail(ana)).plannedPeriodsVersion;
    const swap = await patch(ana, {
      plannedPeriods: [
        { id: a2.id, startDate: "2028-02-29", endDate: "2028-11-30" },
        { id: a3.id, startDate: "2027-10-01", endDate: "2028-01-31" },
      ],
      plannedPeriodsVersion: v4,
    });
    const after4b = await plans(ana);
    check(swap.status === 200 && byId(after4b, a2.id)?.s === "2028-02-29" && byId(after4b, a3.id)?.s === "2027-10-01", "4) two plans can swap dates in one save", { swap: swap.body, after4b });
    // Remove one and add a new one with its dates in the same save.
    const v4c = (await detail(ana)).plannedPeriodsVersion;
    const reuse = await patch(ana, {
      plannedPeriods: [{ id: a3.id, startDate: "2027-10-01", endDate: "2028-01-31" }, { startDate: "2028-02-29", endDate: "2028-11-30" }],
      plannedPeriodsVersion: v4c,
    });
    const after4c = await plans(ana);
    check(reuse.status === 200 && after4c.length === 2 && !byId(after4c, a2.id), "4) a removed plan's dates can be reused by a new row in the same save", { reuse: reuse.body, after4c });
    const history = (await pool.query(`select change_type, count(*)::int as n from employee_planned_period_history where employee_id = $1 group by 1 order by 1`, [ana])).rows;
    check(JSON.stringify(history) === JSON.stringify([{ change_type: "created", n: 4 }, { change_type: "deleted", n: 2 }, { change_type: "updated", n: 3 }]), "4) every add/edit/remove has a history row", history);

    // ---------------------------------------------------------------
    // 5) Stale and concurrent edits.
    // ---------------------------------------------------------------
    const stale = (await detail(ana)).plannedPeriodsVersion;
    const current = (await detail(ana)).plannedPeriods;
    const other = await patch(ana, { plannedPeriods: [...current, { startDate: "2029-04-02", endDate: "2029-11-30" }], plannedPeriodsVersion: stale });
    check(other.status === 200, "5) another Administrator adds a plan", other.body);
    const notesBefore = (await pool.query(`select notes from employees where id = $1`, [ana])).rows[0].notes;
    const late = await patch(ana, { notes: `stale ${RUN_ID}`, plannedPeriods: current, plannedPeriodsVersion: stale });
    check(late.status === 409 && late.body?.code === "planned_periods_changed", "5) a save from the stale form is refused (409)", late.body);
    check((await plans(ana)).length === 3, "5) ...the other person's new plan survives");
    check((await pool.query(`select notes from employees where id = $1`, [ana])).rows[0].notes === notesBefore, "5) ...and the rest of that save wasn't applied either");
    const v5 = (await detail(ana)).plannedPeriodsVersion;
    const [r1, r2] = await Promise.all([
      patch(ana, { plannedPeriods: [...(await detail(ana)).plannedPeriods, { startDate: "2030-04-01", endDate: "2030-11-29" }], plannedPeriodsVersion: v5 }),
      patch(ana, { plannedPeriods: [...(await detail(ana)).plannedPeriods, { startDate: "2031-04-07", endDate: "2031-11-28" }], plannedPeriodsVersion: v5 }),
    ]);
    check([r1.status, r2.status].sort().join(",") === "200,409", "5) two simultaneous saves from the same version: one wins, one gets 409", [r1.status, r2.status, r1.body, r2.body]);
    check((await plans(ana)).length === 4, "5) ...exactly one plan was added");
    // A plan id that belongs to another employee.
    const benV = (await detail(ben)).plannedPeriodsVersion;
    const foreign = await patch(ben, { plannedPeriods: [{ id: a3.id, startDate: "2027-10-01", endDate: "2028-01-31" }], plannedPeriodsVersion: benV });
    check(foreign.status === 409 && (await plans(ben)).length === 0 && byId(await plans(ana), a3.id)?.s === "2027-10-01", "5) another employee's plan id is refused and left alone", foreign.body);
    // Saving other fields without plans leaves them (and the token) alone.
    const vKeep = (await detail(ana)).plannedPeriodsVersion;
    const unrelated = await patch(ana, { notes: `unrelated ${RUN_ID}` });
    check(unrelated.status === 200 && unrelated.body.employee.plannedPeriodsVersion === vKeep && unrelated.body.employee.plannedPeriods.length === 4, "5) a save without plans leaves them unchanged", unrelated.body);

    // ---------------------------------------------------------------
    // 6) Permissions (unchanged): Managers read, Administrators write.
    // ---------------------------------------------------------------
    const mgrView = await timelineRow(ana, manager);
    check(mgrView?.plannedPeriods.length === 4, "6) a Manager sees the plans on the timeline");
    const mgrDir = await call("GET", `/api/employees/${ana}`, manager);
    check(mgrDir.status === 200 && mgrDir.body.employee.plannedPeriods.length === 4, "6) ...and in the Directory");
    const mgrWrite = await patch(ana, { plannedPeriods: [], plannedPeriodsVersion: vKeep }, manager);
    check(mgrWrite.status === 403, "6) a Manager can't change plans", mgrWrite.body);
    check((await patch(ana, { plannedPeriods: [], plannedPeriodsVersion: vKeep }, worker)).status === 403, "6) an Employee can't either");
    check((await call("PATCH", `/api/employees/${ana}`, undefined, { plannedPeriods: [], plannedPeriodsVersion: vKeep })).status === 401, "6) nor can a signed-out request");
    const mgrCreate = await call("POST", "/api/employees", manager, { firstName: `M ${RUN_ID}`, lastName: "QA Planned", nationality: "Canadian", startDate: "2026-05-01", plannedPeriods: [{ startDate: "2027-05-03", endDate: "2027-10-29" }] });
    check(mgrCreate.status === 403, "6) a Manager can't create an employee with plans");
    check((await plans(ana)).length === 4, "6) ...nothing changed");

    // ---------------------------------------------------------------
    // 7) Create with plans (Directory Add Employee).
    // ---------------------------------------------------------------
    const created = await call("POST", "/api/employees", admin, {
      firstName: `Cara ${RUN_ID}`, lastName: "QA Planned", nationality: "Guatemalan", startDate: "2026-05-04",
      plannedPeriods: [{ startDate: "2027-05-03", endDate: "2027-10-29" }, { startDate: "2028-05-01", endDate: "2028-10-27" }],
    });
    if (created.body?.employee?.id) employeeIds.push(created.body.employee.id);
    check(created.status === 201 && created.body.employee.plannedPeriods.length === 2, "7) Add Employee saves plans with the employee", created.body);
    const createdBad = await call("POST", "/api/employees", admin, {
      firstName: `Dup ${RUN_ID}`, lastName: "QA Planned", nationality: "Guatemalan", startDate: "2026-05-04",
      plannedPeriods: [{ startDate: "2027-05-03", endDate: "2027-05-02" }],
    });
    check(createdBad.status === 400 && (await pool.query(`select 1 from employees where first_name = $1`, [`Dup ${RUN_ID}`])).rowCount === 0, "7) an invalid plan blocks the whole create");

    // ---------------------------------------------------------------
    // 8) Planning only: nothing else changes, now or when a plan's dates
    //    arrive (no automatic promotion).
    // ---------------------------------------------------------------
    activityId = (await pool.query(`insert into activities (name, is_active) values ($1, true) returning id`, [`QA Planned Job ${RUN_ID}`])).rows[0].id;
    await pool.query(`insert into employee_activity_assignments (employee_id, activity_id, assigned_by_employee_id) values ($1, $2, $3)`, [ben, activityId, adminId]);
    await pool.query(
      `insert into time_entries (employee_id, entry_type, activity_id, idempotency_key, started_at, ended_at, source) values
         ($1, 'work', $2, gen_random_uuid(), now() - interval '3 days', now() - interval '3 days' + interval '4 hours', 'manual'),
         ($1, 'work', $2, gen_random_uuid(), now() - interval '1 hour', null, 'manual')`,
      [ben, activityId]
    );
    const snapshot = async () =>
      JSON.stringify({
        entries: (await pool.query(`select id, entry_type, started_at, ended_at, activity_id, deleted_at from time_entries where employee_id = $1 order by started_at`, [ben])).rows,
        corrections: (await pool.query(`select count(*)::int as n from time_entry_corrections c join time_entries t on t.id = c.time_entry_id where t.employee_id = $1`, [ben])).rows[0].n,
        events: (await pool.query(`select count(*)::int as n from mobile_time_events where employee_id = $1`, [ben])).rows[0].n,
        jobs: (await pool.query(`select activity_id, unassigned_at from employee_activity_assignments where employee_id = $1`, [ben])).rows,
        devices: (await pool.query(`select count(*)::int as n from device_assignments where employee_id = $1`, [ben])).rows[0].n,
        permitHistory: (await pool.query(`select count(*)::int as n from employee_work_permit_history where employee_id = $1`, [ben])).rows[0].n,
        employee: (
          await pool.query(
            `select is_active, start_date, work_permit_expiry_date, employment_end_date, vacation_start_date, vacation_end_date,
                    break_profile_id, auto_breaks_enabled, security_role_id, updated_at
             from employees where id = $1`,
            [ben]
          )
        ).rows[0],
      });
    const before8 = await snapshot();
    const r8 = await patch(ben, {
      plannedPeriods: [
        { startDate: addDaysToDateStr(today, -40), endDate: addDaysToDateStr(today, -10) }, // already over
        { startDate: today, endDate: today }, // starts and ends today
        { startDate: addDaysToDateStr(today, 30), endDate: addDaysToDateStr(today, 200) },
      ],
      plannedPeriodsVersion: (await detail(ben)).plannedPeriodsVersion,
    });
    check(r8.status === 200 && r8.body.employee.isActive === true, "8) plans save; the employee stays active", r8.body);
    check((await snapshot()) === before8, "8) no time entry, correction, phone event, Job, device, permit history or employee field changed (not even updated_at)");
    const benTl = await timelineRow(ben);
    check(benTl.employmentStartDate === "2026-03-02" && benTl.workPermitExpiryDate === "2027-03-01" && benTl.plannedPeriods.length === 3, "8) past/today plans stay plans: confirmed dates unchanged", benTl);

    // ---------------------------------------------------------------
    // 9) Inactive employees: shown for a plan that hasn't ended (and
    //    counted once), never reactivated; others stay off the timeline.
    // ---------------------------------------------------------------
    const returning = await makeEmployee("Returning", "Employee", "2025-04-07", "2025-11-28", false);
    const gone = await makeEmployee("Gone", "Employee", "2025-04-07", "2025-11-28", false);
    const endsToday = await makeEmployee("EndsToday", "Employee", "2025-04-07", "2025-11-28", false);
    const setPlans = async (id: string, list: { startDate: string; endDate: string }[]) =>
      patch(id, { plannedPeriods: list, plannedPeriodsVersion: (await detail(id)).plannedPeriodsVersion });
    await setPlans(returning, [{ startDate: "2027-04-05", endDate: "2027-11-26" }, { startDate: "2027-06-01", endDate: "2027-09-30" }]);
    await setPlans(gone, [{ startDate: addDaysToDateStr(today, -100), endDate: addDaysToDateStr(today, -1) }]);
    await setPlans(endsToday, [{ startDate: addDaysToDateStr(today, -100), endDate: today }]);
    const all = await timeline();
    const ret = all.find((e) => e.id === returning);
    check(ret && ret.plannedOnly === true && ret.isActive === false && JSON.stringify(ret.statuses) === JSON.stringify(["planned"]), "9) an inactive employee with a future plan is shown, plans only", ret);
    check(all.filter((e) => e.id === returning).length === 1, "9) ...once, however many plans");
    check(!all.some((e) => e.id === gone), "9) an inactive employee whose plans are over stays off", all.map((e) => e.id));
    check(all.some((e) => e.id === endsToday), "9) a plan ending today (Toronto) still counts");
    check((await pool.query(`select is_active from employees where id = $1`, [returning])).rows[0].is_active === false, "9) ...and nobody was reactivated");
    const plannedFilter = await timeline(admin, "?status=planned");
    check(plannedFilter.some((e) => e.id === returning) && plannedFilter.some((e) => e.id === ana) && !plannedFilter.some((e) => e.id === adminId), "9) the 'planned' status filter works", plannedFilter.map((e) => e.id));
    const currentFilter = await timeline(admin, "?status=current");
    check(!currentFilter.some((e) => e.id === returning), "9) an inactive planned-only employee isn't 'current'");

    // ---------------------------------------------------------------
    // 10) The database guards too.
    // ---------------------------------------------------------------
    const dbRefuses = async (sql: string, params: unknown[], code: string) => {
      try {
        await pool.query(sql, params);
        return false;
      } catch (err) {
        return (err as { code?: string }).code === code;
      }
    };
    check(await dbRefuses(`insert into employee_planned_periods (employee_id, start_date, end_date) values ($1, '2030-05-02', '2030-05-01')`, [ben], "23514"), "10) the DB refuses an end before the start");
    check(await dbRefuses(`insert into employee_planned_periods (employee_id, start_date, end_date) values ($1, $2, $3)`, [ben, today, today], "23505"), "10) the DB refuses a duplicate");
  } finally {
    server.close();
    const c = await pool.connect();
    try {
      await c.query("begin");
      await c.query(`delete from time_entries where employee_id = any($1::uuid[])`, [employeeIds]);
      await c.query(`delete from employee_activity_assignments where employee_id = any($1::uuid[])`, [employeeIds]);
      await c.query(`delete from employee_work_permit_history where employee_id = any($1::uuid[]) or changed_by_employee_id = any($1::uuid[])`, [employeeIds]);
      if (activityId) await c.query(`delete from activities where id = $1`, [activityId]);
      await c.query(`delete from employees where id = any($1::uuid[])`, [employeeIds]);
      await c.query("commit");
    } catch (err) {
      await c.query("rollback");
      console.error("cleanup failed, nothing removed:", err);
      fail++;
    } finally {
      c.release();
    }
    const left = await pool.query(`select count(*)::int as n from employees where first_name like $1`, [`% ${RUN_ID}`]);
    const leftPlans = await pool.query(`select count(*)::int as n from employee_planned_periods where employee_id = any($1::uuid[])`, [employeeIds]);
    check(left.rows[0].n === 0 && leftPlans.rows[0].n === 0, "cleanup removed every fixture");
    await pool.end();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

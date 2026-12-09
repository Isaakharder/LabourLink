// Edit Job → Assigned employees, through the real routers over real HTTP
// against the real database. The Job editor and the Employee editor read
// and write the same rows (employee_activity_assignments, migration 067):
// the complete employee list (no paging), add/remove touching only this Job,
// both editors seeing each other's saves, an empty list meaning nobody,
// clients that omit employeeIds preserving assignments, atomic saves with
// the Job's own fields, version conflicts (Job vs Job, Job vs Employee,
// deactivation), permissions, concurrent saves, and work history / work in
// progress left untouched. RUN_ID-suffixed fixtures, removed in one cleanup
// transaction.
//
// Run with: npm run test:job-employees
import "dotenv/config";
import express, { NextFunction, Request, Response } from "express";
import cookieParser from "cookie-parser";
import { AddressInfo } from "net";
import { randomUUID } from "crypto";
import { pool } from "../db";
import { signSession } from "../middleware/auth";
import employeesRouter from "./employees";
import activitiesRouter from "./activities";
import mobileTimeRouter from "./mobileTime";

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
const tag = (s: string) => `QA JobEmp ${s} ${RUN_ID}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.use(cookieParser());
  app.use("/api/employees", employeesRouter);
  app.use("/api/activities", activitiesRouter);
  app.use("/api/mobile", mobileTimeRouter);
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ error: "Internal server error", detail: String(err) });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function call(method: string, path: string, token: string | null, body?: unknown): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers.Cookie = `labourlink_session=${token}`;
    const res = await fetch(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function phone(method: string, path: string, deviceIdentifier: string, body?: unknown): Promise<{ status: number; body: any }> {
    const res = await fetch(`${BASE}/api/mobile${path}`, {
      method,
      headers: { "Content-Type": "application/json", "X-Device-Id": deviceIdentifier },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  const employeeIds: string[] = [];
  const activityIds: string[] = [];
  const deviceIds: string[] = [];

  try {
    const teamRoleId = (await pool.query(`select id from team_roles where name = 'Team Member'`)).rows[0].id;
    const roleId = async (name: string) => (await pool.query(`select id from security_roles where name = $1`, [name])).rows[0].id;
    const employeeRoleId = await roleId("Employee");
    async function actor(label: string, role: string) {
      const id = (
        await pool.query(
          `insert into employees (first_name, last_name, security_role_id, team_role_id, is_active) values ($1, 'QA', $2, $3, true) returning id`,
          [tag(label), await roleId(role), teamRoleId]
        )
      ).rows[0].id;
      employeeIds.push(id);
      return { id, token: signSession({ id, firstName: "QA", lastName: label, securityRole: role, teamRole: "Team Member" }) };
    }
    const admin = await actor("Admin", "Administrator");
    const manager = await actor("Manager", "Manager");
    const supervisor = await actor("Supervisor", "Supervisor");

    async function worker(label: string, active = true) {
      const id = (
        await pool.query(
          `insert into employees (first_name, last_name, security_role_id, team_role_id, is_active) values ($1, 'Worker', $2, $3, $4) returning id`,
          [tag(label), employeeRoleId, teamRoleId, active]
        )
      ).rows[0].id as string;
      employeeIds.push(id);
      return id;
    }
    async function job(name: string, active = true) {
      const id = (await pool.query(`insert into activities (name, is_active, minimum_duration_minutes) values ($1, $2, 0) returning id`, [tag(name), active])).rows[0].id;
      activityIds.push(id);
      return id as string;
    }
    async function assign(employeeId: string, activityId: string) {
      await pool.query(`insert into employee_activity_assignments (employee_id, activity_id, source) values ($1, $2, 'direct')`, [employeeId, activityId]);
    }

    const picking = await job("Picking");
    const lowering = await job("Lowering");
    const packing = await job("Packing");
    const retired = await job("Retired", false);

    const ana = await worker("Ana");
    const ben = await worker("Ben");
    const cy = await worker("Cy");
    const dee = await worker("Dee");
    const gone = await worker("Gone", false);
    await assign(ana, picking);
    await assign(ana, lowering);
    await assign(ben, picking);
    await assign(ben, packing);
    await assign(cy, lowering);
    // An inactive employee who still has an open assignment (e.g. older
    // data): preserved unless explicitly removed.
    await assign(gone, picking);

    const openFor = async (activityId: string) =>
      (await pool.query(`select employee_id from employee_activity_assignments where activity_id = $1 and unassigned_at is null`, [activityId])).rows
        .map((r) => r.employee_id as string)
        .sort();
    const jobsOf = async (employeeId: string) =>
      (await pool.query(`select activity_id from employee_activity_assignments where employee_id = $1 and unassigned_at is null`, [employeeId])).rows
        .map((r) => r.activity_id as string)
        .sort();
    const sorted = (xs: string[]) => [...xs].sort();
    const same = (a: string[], b: string[]) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
    const load = async (activityId: string, token = admin.token) => call("GET", `/api/activities/${activityId}/employees`, token);
    const empForm = async (employeeId: string) => (await call("GET", `/api/employees/${employeeId}`, admin.token)).body.employee;

    // ---------------------------------------------------------------
    // 1) Loading: every employee, assignments flagged, a version.
    // ---------------------------------------------------------------
    const first = await load(picking);
    check(first.status === 200, "1) the Job's employee list loads", first.body);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const byId = new Map<string, any>(first.body.employees.map((e: { id: string }) => [e.id, e]));
    check(byId.get(ana)?.assigned === true && byId.get(ben)?.assigned === true, "1) existing assignments are flagged (preselected)");
    check(byId.get(cy)?.assigned === false && byId.get(dee)?.assigned === false, "1) others are not");
    check(byId.get(gone)?.assigned === true && byId.get(gone)?.isActive === false, "1) inactive employees are included and flagged inactive");
    check(typeof first.body.assignmentsVersion === "string" && first.body.assignmentsVersion.length === 32, "1) a version is returned");
    const ours = first.body.employees.filter((e: { firstName: string }) => e.firstName.startsWith("QA JobEmp")).map((e: { firstName: string }) => e.firstName);
    check(JSON.stringify(ours) === JSON.stringify([...ours].sort((a: string, b: string) => a.toLowerCase().localeCompare(b.toLowerCase()))), "1) alphabetical", ours);
    check((await load(randomUUID())).status === 404, "1) unknown Job → 404");
    check((await load("nope")).status === 400, "1) malformed id → 400");

    // More employees than any one page of results.
    const bulk = (
      await pool.query(
        `insert into employees (first_name, last_name, security_role_id, team_role_id, is_active)
         select $1 || lpad(g::text, 4, '0'), 'Bulk', $2, $3, true from generate_series(1, 260) g returning id`,
        [tag("Bulk "), employeeRoleId, teamRoleId]
      )
    ).rows.map((r) => r.id as string);
    employeeIds.push(...bulk);
    const big = await load(packing);
    const bigIds = new Set(big.body.employees.map((e: { id: string }) => e.id));
    check(bulk.every((id) => bigIds.has(id)), "1) the list is complete (260 extra employees all present)", big.body.employees.length);
    const v0 = big.body.assignmentsVersion;
    const allBulk = await call("PATCH", `/api/activities/${packing}`, admin.token, { employeeIds: [ben, ...bulk], assignmentsVersion: v0 });
    check(allBulk.status === 200 && (await openFor(packing)).length === 261, "1) saving 261 employees at once works", allBulk.body);
    check(allBulk.body.activity.assignedEmployeeCount === 261, "1) the Jobs list count reflects it");

    // ---------------------------------------------------------------
    // 2) Adding / removing touches only this Job.
    // ---------------------------------------------------------------
    const anaBefore = await jobsOf(ana);
    const benBefore = await jobsOf(ben);
    const v1 = (await load(picking)).body.assignmentsVersion;
    const r2 = await call("PATCH", `/api/activities/${picking}`, admin.token, { employeeIds: [ana, cy, gone], assignmentsVersion: v1 });
    check(r2.status === 200, "2) add Cy, remove Ben", r2.body);
    check(same(await openFor(picking), [ana, cy, gone]), "2) exactly the chosen employees have the Job");
    check(same(await jobsOf(ana), anaBefore), "2) a kept employee's Jobs are unchanged");
    check(same(await jobsOf(ben), benBefore.filter((j) => j !== picking)), "2) a removed employee keeps every other Job");
    check(same(await jobsOf(cy), [lowering, picking]), "2) an added employee keeps their other Jobs too");
    const audit = await pool.query(
      `select employee_id, assigned_by_employee_id, unassigned_by_employee_id, unassigned_at, source from employee_activity_assignments where activity_id = $1 and employee_id = any($2::uuid[])`,
      [picking, [ben, cy]]
    );
    check(
      audit.rows.some((r) => r.employee_id === cy && r.assigned_by_employee_id === admin.id && r.source === "direct" && !r.unassigned_at) &&
        audit.rows.some((r) => r.employee_id === ben && r.unassigned_by_employee_id === admin.id && r.unassigned_at),
      "2) who added/removed is recorded; the removed row is closed, not deleted",
      audit.rows
    );

    // ---------------------------------------------------------------
    // 3) Both editors read and write the same assignments.
    // ---------------------------------------------------------------
    const cyForm = await empForm(cy);
    check(cyForm.assignedActivities.some((a: { id: string }) => a.id === picking), "3) Edit Employee shows the Job added in Edit Job");
    const benForm = await empForm(ben);
    check(!benForm.assignedActivities.some((a: { id: string }) => a.id === picking), "3) ...and not the one removed there");
    const viaEmp = await call("PATCH", `/api/employees/${dee}`, admin.token, {
      activityIds: [picking],
      activityAssignmentsVersion: (await empForm(dee)).activityAssignmentsVersion,
    });
    check(viaEmp.status === 200, "3) Edit Employee adds Picking to Dee", viaEmp.body);
    const afterEmp = await load(picking);
    check(afterEmp.body.employees.find((e: { id: string }) => e.id === dee)?.assigned === true, "3) Edit Job shows it");
    check(afterEmp.body.assignmentsVersion !== (await load(lowering)).body.assignmentsVersion, "3) versions are per Job");

    // ---------------------------------------------------------------
    // 4) Empty list = nobody; omitted = unchanged.
    // ---------------------------------------------------------------
    const lv = (await load(lowering)).body.assignmentsVersion;
    const empty = await call("PATCH", `/api/activities/${lowering}`, admin.token, { employeeIds: [], assignmentsVersion: lv });
    check(empty.status === 200 && (await openFor(lowering)).length === 0, "4) an empty list means nobody has the Job", empty.body);
    check(same(await jobsOf(ana), [picking]), "4) ...and their other Jobs are untouched");
    const pickBefore = await openFor(picking);
    const oldClient = await call("PATCH", `/api/activities/${picking}`, admin.token, {
      name: tag("Picking"),
      normalSpeed: null,
      speedUnit: null,
      minimumDurationMinutes: 5,
      isActive: true,
      questions: [],
    });
    check(oldClient.status === 200 && same(await openFor(picking), pickBefore), "4) a client that omits employeeIds preserves assignments", oldClient.body);
    await call("PATCH", `/api/activities/${picking}`, admin.token, { isActive: false });
    await call("PATCH", `/api/activities/${picking}`, admin.token, { isActive: true });
    check(same(await openFor(picking), pickBefore), "4) deactivate/reactivate preserves assignments");
    const noVersion = await call("PATCH", `/api/activities/${picking}`, admin.token, { employeeIds: [] });
    check(noVersion.status === 400 && same(await openFor(picking), pickBefore), "4) employeeIds without a version is refused", noVersion.body);
    const onlyEmployees = await call("PATCH", `/api/activities/${picking}`, admin.token, {
      employeeIds: pickBefore,
      assignmentsVersion: (await load(picking)).body.assignmentsVersion,
    });
    check(onlyEmployees.status === 200 && same(await openFor(picking), pickBefore), "4) re-saving the same list changes nothing");

    // ---------------------------------------------------------------
    // 5) Validation and atomic rollback with the Job's own fields.
    // ---------------------------------------------------------------
    const pv = (await load(picking)).body.assignmentsVersion;
    const unknown = await call("PATCH", `/api/activities/${picking}`, admin.token, {
      name: tag("Renamed"),
      minimumDurationMinutes: 9,
      employeeIds: [ana, randomUUID()],
      assignmentsVersion: pv,
    });
    check(unknown.status === 400 && /no longer exist/.test(unknown.body?.errors?.employeeIds ?? ""), "5) an unknown employee is refused", unknown.body);
    const pickRow = (await pool.query(`select name, minimum_duration_minutes from activities where id = $1`, [picking])).rows[0];
    check(pickRow.name === tag("Picking") && pickRow.minimum_duration_minutes === 5, "5) ...and the Job's field changes are rolled back too", pickRow);
    check(same(await openFor(picking), pickBefore), "5) ...and assignments are unchanged");
    check((await call("PATCH", `/api/activities/${picking}`, admin.token, { employeeIds: ["x"], assignmentsVersion: pv })).status === 400, "5) a malformed id is refused");
    check((await call("PATCH", `/api/activities/${picking}`, admin.token, { employeeIds: ana, assignmentsVersion: pv })).status === 400, "5) a non-list is refused");
    const dupName = await call("PATCH", `/api/activities/${picking}`, admin.token, { name: tag("Packing"), employeeIds: [ben], assignmentsVersion: pv });
    check(dupName.status === 409 && same(await openFor(picking), pickBefore), "5) a duplicate-name failure rolls back the employee changes", dupName.body);

    const rv = (await load(retired)).body.assignmentsVersion;
    const toInactive = await call("PATCH", `/api/activities/${retired}`, admin.token, { minimumDurationMinutes: 3, employeeIds: [ana], assignmentsVersion: rv });
    check(toInactive.status === 400 && (await openFor(retired)).length === 0, "5) an inactive Job can't be given to anyone", toInactive.body);
    check((await pool.query(`select minimum_duration_minutes from activities where id = $1`, [retired])).rows[0].minimum_duration_minutes === 0, "5) ...rolled back");
    const activateAndAssign = await call("PATCH", `/api/activities/${retired}`, admin.token, { isActive: true, employeeIds: [ana], assignmentsVersion: rv });
    check(activateAndAssign.status === 200 && same(await openFor(retired), [ana]), "5) activating and assigning in one save works", activateAndAssign.body);
    await call("PATCH", `/api/activities/${retired}`, admin.token, { isActive: false });
    const removeFromInactive = await call("PATCH", `/api/activities/${retired}`, admin.token, {
      employeeIds: [],
      assignmentsVersion: (await load(retired)).body.assignmentsVersion,
    });
    check(removeFromInactive.status === 200 && (await openFor(retired)).length === 0, "5) removing employees from an inactive Job is allowed");

    // Hidden inactive assignment preserved when the client sends it back.
    check((await openFor(picking)).includes(gone), "5) the inactive employee's assignment is still there");

    // ---------------------------------------------------------------
    // 6) Permissions: unchanged — only Administrators change assignments.
    // ---------------------------------------------------------------
    const permV = (await load(picking)).body.assignmentsVersion;
    for (const who of [manager, supervisor]) {
      const r = await call("PATCH", `/api/activities/${picking}`, who.token, { employeeIds: [], assignmentsVersion: permV });
      check(r.status === 403, `6) a ${who === manager ? "Manager" : "Supervisor"} can't change a Job's employees`, r.status);
    }
    check((await call("PATCH", `/api/activities/${picking}`, null, { employeeIds: [], assignmentsVersion: permV })).status === 401, "6) signed out is refused");
    check(same(await openFor(picking), pickBefore), "6) ...nothing changed");
    check((await load(picking, manager.token)).status === 200, "6) a Manager can view the list (as with the employee list)");
    check((await load(picking, supervisor.token)).status === 403, "6) a Supervisor can't");
    check((await call("GET", `/api/activities/${picking}/employees`, null)).status === 401, "6) signed out can't");

    // ---------------------------------------------------------------
    // 7) Conflicts: stale Job form, stale Employee form, deactivation.
    // ---------------------------------------------------------------
    const stale = (await load(picking)).body.assignmentsVersion;
    const staleEmp = (await empForm(ben)).activityAssignmentsVersion;
    // Someone adds Ben through Edit Job...
    const fresh = await call("PATCH", `/api/activities/${picking}`, admin.token, { employeeIds: [...pickBefore, ben], assignmentsVersion: stale });
    check(fresh.status === 200, "7) first save wins");
    // ...then a Job form loaded before that tries to save.
    const lost = await call("PATCH", `/api/activities/${picking}`, admin.token, { name: tag("Picking X"), employeeIds: [ana], assignmentsVersion: stale });
    check(lost.status === 409 && lost.body.code === "activity_assignments_changed" && /changed by someone else/.test(lost.body.error), "7) a stale Job form gets a clear 409", lost.body);
    check((await openFor(picking)).includes(ben) && (await pool.query(`select name from activities where id = $1`, [picking])).rows[0].name === tag("Picking"), "7) ...and nothing of it is saved");
    // ...and an Employee form for Ben opened before Edit Job changed him.
    const staleEmpSave = await call("PATCH", `/api/employees/${ben}`, admin.token, { notes: "x", activityIds: [packing], activityAssignmentsVersion: staleEmp });
    check(staleEmpSave.status === 409 && staleEmpSave.body.code === "activity_assignments_changed", "7) a stale Employee form gets a 409", staleEmpSave.body);
    check((await jobsOf(ben)).includes(picking) && (await pool.query(`select notes from employees where id = $1`, [ben])).rows[0].notes === null, "7) ...and nothing of it is saved");
    const freshEmp = await call("PATCH", `/api/employees/${ben}`, admin.token, { activityIds: [packing, picking], activityAssignmentsVersion: (await empForm(ben)).activityAssignmentsVersion });
    check(freshEmp.status === 200, "7) with the current version it saves", freshEmp.body);
    const fieldOnly = await call("PATCH", `/api/employees/${ben}`, admin.token, { notes: "only notes" });
    check(fieldOnly.status === 200 && (await jobsOf(ben)).includes(picking), "7) an employee save without activityIds never touches Jobs");
    const legacy = await call("PATCH", `/api/employees/${ben}`, admin.token, { activityIds: [packing, picking] });
    check(legacy.status === 200, "7) a legacy Employee form without a version still saves (previous behaviour)");
    // Deactivating an employee closes their rows → a Job form from before is stale.
    const beforeDeact = (await load(packing)).body.assignmentsVersion;
    const tmp = await worker("Leaving");
    await assign(tmp, packing);
    const vWithTmp = (await load(packing)).body.assignmentsVersion;
    check(vWithTmp !== beforeDeact, "7) any assignment change changes the version");
    await call("PATCH", `/api/employees/${tmp}`, admin.token, { isActive: false });
    const afterDeact = await call("PATCH", `/api/activities/${packing}`, admin.token, { employeeIds: [ben], assignmentsVersion: vWithTmp });
    check(afterDeact.status === 409, "7) deactivating an employee makes an open Job form stale", afterDeact.body);

    // ---------------------------------------------------------------
    // 8) Concurrent saves: never a silent overwrite, never a mix.
    // ---------------------------------------------------------------
    for (let round = 0; round < 6; round++) {
      // Start each round from nobody, so both racing lists are real changes
      // (a save that changes nothing can't make another save stale).
      await call("PATCH", `/api/activities/${lowering}`, admin.token, { employeeIds: [], assignmentsVersion: (await load(lowering)).body.assignmentsVersion });
      const v = (await load(lowering)).body.assignmentsVersion;
      const [ra, rb] = await Promise.all([
        call("PATCH", `/api/activities/${lowering}`, admin.token, { employeeIds: [ana, ben], assignmentsVersion: v }),
        call("PATCH", `/api/activities/${lowering}`, admin.token, { employeeIds: [cy, dee], assignmentsVersion: v }),
      ]);
      const now = await openFor(lowering);
      const ok = [ra, rb].filter((r) => r.status === 200).length;
      const conflicts = [ra, rb].filter((r) => r.status === 409).length;
      check(ok === 1 && conflicts === 1, "8) two Job saves from the same version: one wins, one gets 409", [ra.status, rb.status]);
      check((ra.status === 200 && same(now, [ana, ben])) || (rb.status === 200 && same(now, [cy, dee])), "8) the result is exactly the winner's list", now);
    }
    for (let round = 0; round < 6; round++) {
      // Job editor and Employee editor, both opened before either saved,
      // both changing Dee's Lowering assignment.
      const jv = (await load(lowering)).body.assignmentsVersion;
      const deeForm = await empForm(dee);
      const deeHas = (await jobsOf(dee)).includes(lowering);
      const jobWants = deeHas ? (await openFor(lowering)).filter((id) => id !== dee) : [...(await openFor(lowering)), dee];
      const empWants = deeForm.assignedActivities.filter((a: { isActive: boolean }) => a.isActive).map((a: { id: string }) => a.id).filter((id: string) => id !== lowering);
      const [rj, re] = await Promise.all([
        call("PATCH", `/api/activities/${lowering}`, admin.token, { employeeIds: jobWants, assignmentsVersion: jv }),
        call("PATCH", `/api/employees/${dee}`, admin.token, {
          activityIds: deeHas ? empWants : [...empWants, lowering],
          activityAssignmentsVersion: deeForm.activityAssignmentsVersion,
        }),
      ]);
      check([rj.status, re.status].filter((s) => s === 200).length === 1 && [rj.status, re.status].includes(409), "8) Job vs Employee save on the same assignment: one wins, the other 409", [rj.status, re.status]);
    }
    // Disjoint saves of different Jobs with overlapping employees: no deadlock.
    const [d1, d2, d3] = await Promise.all([
      call("PATCH", `/api/activities/${picking}`, admin.token, { employeeIds: [ana, ben, cy, dee, gone], assignmentsVersion: (await load(picking)).body.assignmentsVersion }),
      call("PATCH", `/api/activities/${lowering}`, admin.token, { employeeIds: [dee, cy, ben, ana], assignmentsVersion: (await load(lowering)).body.assignmentsVersion }),
      call("PATCH", `/api/employees/${ana}`, admin.token, { notes: "parallel" }),
    ]);
    check(d1.status === 200 && d2.status === 200 && d3.status === 200, "8) saves of different Jobs sharing employees all succeed (no deadlock)", [d1.status, d2.status, d3.status]);

    // ---------------------------------------------------------------
    // 9) Work history, work in progress and the phone.
    // ---------------------------------------------------------------
    const deviceIdentifier = `qa-jobemp-${RUN_ID}`;
    const deviceRowId = (await pool.query(`insert into devices (device_identifier, device_name, is_active) values ($1, $2, true) returning id`, [deviceIdentifier, tag("Phone")])).rows[0].id;
    deviceIds.push(deviceRowId);
    await pool.query(`insert into device_assignments (device_id, employee_id) values ($1, $2)`, [deviceRowId, cy]);
    const phoneJobs = async () => ((await phone("GET", "/activities", deviceIdentifier)).body?.activities ?? []).map((a: { id: string }) => a.id).sort();
    check((await phoneJobs()).includes(picking), "9) Cy's phone offers Picking");

    const past = (
      await pool.query(
        `insert into time_entries (employee_id, entry_type, activity_id, idempotency_key, started_at, ended_at, source)
         values ($1, 'work', $2, gen_random_uuid(), now() - interval '2 days', now() - interval '2 days' + interval '1 hour', 'manual')
         returning id, started_at, ended_at`,
        [cy, picking]
      )
    ).rows[0];
    await sleep(30);
    const whileAssigned = new Date().toISOString();
    await sleep(30);
    const running = (
      await pool.query(
        `insert into time_entries (employee_id, entry_type, activity_id, idempotency_key, started_at, source)
         values ($1, 'work', $2, gen_random_uuid(), now() - interval '20 minutes', 'auto')
         returning id, started_at`,
        [ana, picking]
      )
    ).rows[0];
    const entriesBefore = (await pool.query(`select count(*)::int as n from time_entries where employee_id = any($1::uuid[])`, [[ana, cy]])).rows[0].n;

    const rm = await call("PATCH", `/api/activities/${picking}`, admin.token, { employeeIds: [ben, dee, gone], assignmentsVersion: (await load(picking)).body.assignmentsVersion });
    check(rm.status === 200, "9) removing Ana (working right now) and Cy from Picking succeeds", rm.body);
    const runAfter = (await pool.query(`select activity_id, started_at, ended_at from time_entries where id = $1`, [running.id])).rows[0];
    check(runAfter.activity_id === picking && runAfter.ended_at === null && runAfter.started_at.getTime() === running.started_at.getTime(), "9) Ana's in-progress Picking entry keeps running, unchanged", runAfter);
    const pastAfter = (await pool.query(`select activity_id, started_at, ended_at from time_entries where id = $1`, [past.id])).rows[0];
    check(pastAfter.activity_id === picking && pastAfter.ended_at.getTime() === past.ended_at.getTime(), "9) Cy's past entry is untouched");
    const entriesAfter = (await pool.query(`select count(*)::int as n from time_entries where employee_id = any($1::uuid[])`, [[ana, cy]])).rows[0].n;
    check(entriesAfter === entriesBefore, "9) no time entries were added or deleted");
    check(!(await phoneJobs()).includes(picking), "9) Cy's phone no longer offers Picking on its next refresh");
    const ev = { clientEventId: randomUUID(), deviceSeq: 1, eventType: "work_start", occurredAtUtc: whileAssigned, activityId: picking, answers: null };
    const s1 = await phone("POST", "/sync/events", deviceIdentifier, { events: [ev] });
    check(s1.body?.results?.[0]?.status === "accepted", "9) an offline event recorded while Cy still had the Job still syncs", s1.body);
  } finally {
    server.close();
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(`delete from mobile_time_events where device_id = any($1::uuid[])`, [deviceIds]);
      await client.query(`delete from device_sync_state where device_id = any($1::uuid[])`, [deviceIds]);
      await client.query(`delete from time_entries where employee_id = any($1::uuid[])`, [employeeIds]);
      await client.query(`delete from device_assignments where device_id = any($1::uuid[]) or employee_id = any($2::uuid[])`, [deviceIds, employeeIds]);
      await client.query(`delete from devices where id = any($1::uuid[])`, [deviceIds]);
      await client.query(`delete from employee_activity_assignments where employee_id = any($1::uuid[]) or activity_id = any($2::uuid[])`, [employeeIds, activityIds]);
      await client.query(`delete from web_sessions where employee_id = any($1::uuid[])`, [employeeIds]);
      await client.query(`delete from activities where id = any($1::uuid[])`, [activityIds]);
      await client.query(`delete from employees where id = any($1::uuid[])`, [employeeIds]);
      await client.query("commit");
    } catch (err) {
      await client.query("rollback");
      console.error("cleanup failed, nothing removed:", err);
      fail++;
    } finally {
      client.release();
    }
    const orphans = await pool.query(`select count(*)::int as n from employees where first_name like $1`, [`QA JobEmp % ${RUN_ID}`]);
    check(orphans.rows[0].n === 0, "cleanup removed every fixture employee");
    await pool.end();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  process.exit(1);
});

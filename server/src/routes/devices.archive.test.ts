// GET /api/devices archiving (routes/devices.ts): a device continuously
// unassigned for ARCHIVE_AFTER_DAYS is left out of the default list and
// returned with ?includeArchived=true. Visibility only: nothing is changed.
// Also checks that device management keeps the same permissions
// (Administrator/Manager only) and that pairing and deactivation still work.
//
// Runs the real router over HTTP against a throwaway database, like
// deviceAssignment.test.ts.
//
// Run with: npm run test:devices-archive
import "dotenv/config";
import express, { NextFunction, Request, Response } from "express";
import cookieParser from "cookie-parser";
import { AddressInfo } from "net";
import { randomUUID } from "crypto";
import { pool } from "../db";
import { signSession } from "../middleware/auth";
import devicesRouter, { ARCHIVE_AFTER_DAYS } from "./devices";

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
const EMAIL_PATTERN = `qa-devices-archive-%-${RUN_ID}@test.local`;

async function main() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/devices", devicesRouter);
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function call(method: string, path: string, token: string, body?: unknown) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { "Content-Type": "application/json", Cookie: `labourlink_session=${token}` },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  }

  const fakePinHash = "$2a$10$QAplaceholderQAplaceholderQAplaceholderQAplaceholde";
  const employeeIds: string[] = [];
  const deviceIds: string[] = [];
  const pairingRequestIds: string[] = [];

  try {
    const teamRoleId = (await pool.query(`select id from team_roles where name = 'Team Member'`)).rows[0].id;
    const roleId = async (name: string) => (await pool.query(`select id from security_roles where name = $1`, [name])).rows[0].id;
    async function employee(label: string, role: string) {
      const { rows } = await pool.query(
        `insert into employees (first_name, last_name, email, security_role_id, team_role_id, settings_pin_hash, is_active)
         values ('QA', $1, $2, $3, $4, $5, true) returning id, first_name, last_name`,
        [`${label} ${RUN_ID}`, `qa-devices-archive-${label.toLowerCase()}-${RUN_ID}@test.local`, await roleId(role), teamRoleId, fakePinHash]
      );
      employeeIds.push(rows[0].id);
      return rows[0] as { id: string; first_name: string; last_name: string };
    }
    const token = (e: { id: string; first_name: string; last_name: string }, securityRole: string) =>
      signSession({ id: e.id, firstName: e.first_name, lastName: e.last_name, securityRole, teamRole: "Team Member" });

    const admin = await employee("Admin", "Administrator");
    const manager = await employee("Manager", "Manager");
    const supervisor = await employee("Supervisor", "Supervisor");
    const worker = await employee("Worker", "Employee");
    const adminToken = token(admin, "Administrator");

    // A paired device; `lastSeen` and assignment history set directly.
    async function device(label: string, lastSeen: string) {
      const { rows } = await pool.query(
        `insert into devices (device_identifier, device_name, is_active, date_paired, last_seen)
         values ($1, $2, true, now() - interval '200 days', $3::timestamptz) returning id`,
        [randomUUID(), `QA Archive ${label} ${RUN_ID}`, lastSeen]
      );
      deviceIds.push(rows[0].id);
      return rows[0].id as string;
    }
    async function assignment(deviceId: string, employeeId: string, assignedAt: string, unassignedAt: string | null) {
      await pool.query(
        `insert into device_assignments (device_id, employee_id, assigned_at, unassigned_at) values ($1, $2, $3::timestamptz, $4::timestamptz)`,
        [deviceId, employeeId, assignedAt, unassignedAt]
      );
    }
    const ago = (sql: string) => `now() - interval '${sql}'`;
    const ts = async (expr: string) => (await pool.query(`select (${expr}) as t`)).rows[0].t.toISOString() as string;
    const list = async (includeArchived = false) =>
      call("GET", `/api/devices${includeArchived ? "?includeArchived=true" : ""}`, adminToken);
    const find = (r: { body: any }, id: string) => (r.body?.devices ?? []).find((d: any) => d.id === id);

    // Assigned, but not seen for 6 months: always listed.
    const assignedOld = await device("assigned-old", await ts(ago("180 days")));
    const holder = await employee("Holder", "Employee");
    await assignment(assignedOld, holder.id, await ts(ago("190 days")), null);

    // Unassigned 13 days 23 hours ago: still listed.
    const recent = await device("recent", await ts(ago("20 days")));
    await assignment(recent, worker.id, await ts(ago("40 days")), await ts(ago("13 days 23 hours")));

    // Unassigned exactly 14 days ago: archived at the boundary.
    const boundary = await device("boundary", await ts(ago("30 days")));
    await assignment(boundary, worker.id, await ts(ago("60 days")), await ts(ago(`${ARCHIVE_AFTER_DAYS} days`)));

    // Offline for months but only unassigned today: listed (Last seen plays no part).
    const offlineToday = await device("offline-today", await ts(ago("150 days")));
    const other = await employee("Other", "Employee");
    await assignment(offlineToday, other.id, await ts(ago("160 days")), await ts(ago("1 hour")));

    // Seen yesterday but unassigned 30 days ago: archived (Last seen plays no part).
    const seenRecently = await device("seen-recently", await ts(ago("1 day")));
    await assignment(seenRecently, other.id, await ts(ago("90 days")), await ts(ago("30 days")));

    // Several past assignments: measured from the most recent unassignment.
    const several = await device("several", await ts(ago("100 days")));
    await assignment(several, worker.id, await ts(ago("100 days")), await ts(ago("80 days")));
    await assignment(several, other.id, await ts(ago("79 days")), await ts(ago("3 days")));

    // No assignment history at all: no recorded unassignment, never archived.
    const noHistory = await device("no-history", await ts(ago("300 days")));

    // A deactivated phone still assigned: assigned, so listed.
    const deactivatedAssigned = await device("deactivated-assigned", await ts(ago("100 days")));
    const holder2 = await employee("Holder2", "Employee");
    await assignment(deactivatedAssigned, holder2.id, await ts(ago("120 days")), null);
    await pool.query(`update devices set is_active = false where id = $1`, [deactivatedAssigned]);

    const before = (await pool.query(`select * from devices where id = any($1::uuid[]) order by id`, [deviceIds])).rows;
    const assignmentsBefore = (await pool.query(`select * from device_assignments where device_id = any($1::uuid[]) order by id`, [deviceIds])).rows;

    const r = await list();
    check(r.status === 200, "default list loads", r.status);
    check(r.body?.archiveAfterDays === 14, "archive period is 14 days", r.body?.archiveAfterDays);
    check(Boolean(find(r, assignedOld)) && find(r, assignedOld).archived === false && find(r, assignedOld).unassigned_since === null, "assigned device unseen for 6 months is listed", find(r, assignedOld));
    check(Boolean(find(r, deactivatedAssigned)), "deactivated but assigned device is listed");
    check(Boolean(find(r, recent)) && find(r, recent).archived === false, "unassigned 13 d 23 h ago: listed", find(r, recent));
    check(!find(r, boundary), "unassigned exactly 14 days ago: archived (hidden by default)");
    check(Boolean(find(r, offlineToday)), "offline for months but unassigned today: listed", find(r, offlineToday));
    check(!find(r, seenRecently), "seen yesterday but unassigned 30 days ago: archived");
    check(Boolean(find(r, several)) && new Date(find(r, several).unassigned_since).getTime() > Date.now() - 4 * 86400e3, "several assignments: measured from the latest unassignment", find(r, several));
    check(Boolean(find(r, noHistory)) && find(r, noHistory).unassigned_since === null && find(r, noHistory).archived === false, "no assignment history: listed, never archived", find(r, noHistory));
    const archivedAll = await list(true);
    check(Boolean(find(archivedAll, boundary)) && find(archivedAll, boundary).archived === true, "Show archived: boundary device returned, marked archived", find(archivedAll, boundary));
    check(Boolean(find(archivedAll, seenRecently)) && find(archivedAll, seenRecently).archived === true, "Show archived: 30-day device returned, marked archived");
    check(archivedAll.body.devices.length === r.body.devices.length + r.body.archivedCount, "archivedCount matches what the toggle adds", {
      all: archivedAll.body.devices.length,
      visible: r.body.devices.length,
      archived: r.body.archivedCount,
    });
    check(r.body.archivedCount >= 2 && archivedAll.body.archivedCount === r.body.archivedCount, "archivedCount reported either way", r.body.archivedCount);

    // Visibility only: listing changed no device or assignment record.
    const after = (await pool.query(`select * from devices where id = any($1::uuid[]) order by id`, [deviceIds])).rows;
    const assignmentsAfter = (await pool.query(`select * from device_assignments where device_id = any($1::uuid[]) order by id`, [deviceIds])).rows;
    check(JSON.stringify(after) === JSON.stringify(before), "archiving changed no device record");
    check(JSON.stringify(assignmentsAfter) === JSON.stringify(assignmentsBefore), "archiving changed no assignment record");

    // Pending pairing requests are always listed.
    const pending = (
      await pool.query(
        `insert into pairing_requests (pairing_code, device_identifier, status, expires_at, created_at)
         values ($1, $2, 'pending', now() + interval '10 minutes', now()) returning id`,
        [`QA-${randomUUID().slice(0, 8)}`, randomUUID()]
      )
    ).rows[0].id;
    pairingRequestIds.push(pending);
    const reqs = await call("GET", "/api/devices/pairing-requests", adminToken);
    check(reqs.status === 200 && reqs.body.requests.some((x: any) => x.id === pending), "pending pairing request is listed", reqs.body);

    // Reassignment: approving a pairing request for the archived phone (same
    // device identifier) assigns it, and it is listed again at once.
    const boundaryIdentifier = (await pool.query(`select device_identifier from devices where id = $1`, [boundary])).rows[0].device_identifier;
    const repair = (
      await pool.query(
        `insert into pairing_requests (pairing_code, device_identifier, status, expires_at) values ($1, $2, 'pending', now() + interval '10 minutes') returning id`,
        [`QA-${randomUUID().slice(0, 8)}`, boundaryIdentifier]
      )
    ).rows[0].id;
    pairingRequestIds.push(repair);
    const newHolder = await employee("NewHolder", "Employee");
    const approve = await call("POST", `/api/devices/pairing-requests/${repair}/approve`, adminToken, { deviceName: `QA Archive boundary ${RUN_ID}`, employeeId: newHolder.id });
    check(approve.status === 200 && approve.body.deviceId === boundary, "archived phone re-paired to an employee", approve.body);
    const r2 = await list();
    check(Boolean(find(r2, boundary)) && find(r2, boundary).employee_id === newHolder.id && find(r2, boundary).archived === false, "reassigned device listed immediately", find(r2, boundary));

    // Unassigned again (the employee gets a replacement phone): a fresh
    // 14-day period starts, so it stays listed.
    const replacement = (
      await pool.query(
        `insert into pairing_requests (pairing_code, device_identifier, status, expires_at) values ($1, $2, 'pending', now() + interval '10 minutes') returning id`,
        [`QA-${randomUUID().slice(0, 8)}`, randomUUID()]
      )
    ).rows[0].id;
    pairingRequestIds.push(replacement);
    const approve2 = await call("POST", `/api/devices/pairing-requests/${replacement}/approve`, adminToken, { deviceName: `QA Archive replacement ${RUN_ID}`, employeeId: newHolder.id });
    check(approve2.status === 200, "replacement phone paired", approve2.body);
    if (approve2.body?.deviceId) deviceIds.push(approve2.body.deviceId);
    const r3 = await list();
    const again = find(r3, boundary);
    check(Boolean(again) && again.employee_id === null && again.archived === false && Date.now() - new Date(again.unassigned_since).getTime() < 60e3, "unassigned again: fresh period, listed with today's date", again);

    // Deactivation still works and doesn't hide an assigned device.
    const deact = await call("POST", `/api/devices/${assignedOld}/deactivate`, adminToken);
    check(deact.status === 204, "deactivate still works", deact.status);
    const r4 = await list();
    check(Boolean(find(r4, assignedOld)) && find(r4, assignedOld).is_active === false, "deactivated assigned device still listed", find(r4, assignedOld));

    // Permissions are unchanged: Administrator and Manager only.
    const managerToken = token(manager, "Manager");
    check((await call("GET", "/api/devices", managerToken)).status === 200, "Manager can view devices");
    check((await call("GET", "/api/devices?includeArchived=true", managerToken)).status === 200, "Manager can view archived devices");
    for (const [who, t] of [
      ["Supervisor", token(supervisor, "Supervisor")],
      ["Employee", token(worker, "Employee")],
    ] as const) {
      check((await call("GET", "/api/devices", t)).status === 403, `${who} cannot view devices`);
      check((await call("GET", "/api/devices?includeArchived=true", t)).status === 403, `${who} cannot view archived devices`);
      check((await call("GET", "/api/devices/pairing-requests", t)).status === 403, `${who} cannot view pairing requests`);
      check((await call("POST", `/api/devices/pairing-requests/${randomUUID()}/approve`, t, { deviceName: "x", employeeId: worker.id })).status === 403, `${who} cannot approve pairing`);
      check((await call("POST", `/api/devices/${recent}/deactivate`, t)).status === 403, `${who} cannot deactivate`);
    }
    check((await call("GET", "/api/devices", "")).status === 401, "signed out: refused");
  } finally {
    server.close();
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(`delete from pairing_requests where id = any($1::uuid[]) or resulting_device_id = any($2::uuid[])`, [pairingRequestIds, deviceIds]);
      await client.query(`delete from device_assignments where device_id = any($1::uuid[])`, [deviceIds]);
      await client.query(`delete from devices where id = any($1::uuid[])`, [deviceIds]);
      await client.query(`delete from employees where id = any($1::uuid[])`, [employeeIds]);
      await client.query("commit");
    } catch (err) {
      await client.query("rollback");
      console.error("cleanup failed, nothing was removed:", err);
      fail++;
    } finally {
      client.release();
    }
    const leftover = await pool.query(`select count(*) from employees where email like $1`, [EMAIL_PATTERN]);
    check(Number(leftover.rows[0].count) === 0, "all QA fixtures cleaned up");
  }

  console.log(`devices archive: ${pass} passed, ${fail} failed`);
  await pool.end();
  if (fail > 0) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  await pool.end().catch(() => {});
  process.exit(1);
});

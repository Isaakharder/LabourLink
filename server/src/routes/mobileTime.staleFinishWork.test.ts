// A synced Finish Work only ends the shift it was tapped in. A delayed one
// from a phone's offline queue that happened before the currently open
// shift started belongs to an earlier, already-closed shift and must leave
// the open shift alone. (Current app builds send every Finish Work through
// sync; the old direct end-day route is unchanged, see mobileTime.ts.)
//
// Before the fix:
//   - with work-end rounding, the 1-second floor closed the new shift one
//     second after it started (A, C);
//   - without rounding, sync already refused it, but only through the
//     ended-after-started constraint with a generic clock-anomaly reason
//     (B now checks the specific reason).
//
// Also checks that a genuine Finish Work for the open shift still closes it
// with rounding (D1), including a Finish Work tapped before the open job
// segment started (D2) and one tapped between the raw tap and the
// rounded-forward shift start (D3).
//
// Run with: npm run test:stale-finish-work
import "dotenv/config";
import express, { NextFunction, Request, Response } from "express";
import cookieParser from "cookie-parser";
import { AddressInfo } from "net";
import { randomUUID } from "crypto";
import { pool } from "../db";
import { signSession } from "../middleware/auth";
import { zonedWallTimeToUtc } from "../lib/timezone";
import mobileTimeRouter from "./mobileTime";
import mobileSyncConflictsRouter from "./mobileSyncConflicts";

let pass = 0;
let fail = 0;
function check(condition: boolean, label: string, extra?: unknown) {
  if (condition) {
    pass++;
  } else {
    fail++;
    console.error(`FAIL: ${label}`, extra !== undefined ? JSON.stringify(extra) : "");
  }
}

const RUN_ID = Date.now();
const EMAIL_PATTERN = `qa-stale-finish-%-${RUN_ID}@test.local`;
// Fixed past dates in Toronto wall time; sync keeps every event's own time.
const at = (day: number, h: number, m = 0) => zonedWallTimeToUtc(2019, 7, day, h, m, 0).toISOString();
const iso = (v: Date | string | null) => (v === null ? null : new Date(v).toISOString());

async function main() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/mobile", mobileTimeRouter);
  app.use("/api/mobile-sync", mobileSyncConflictsRouter);
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ error: "Internal server error", detail: String(err) });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function sync(deviceIdentifier: string, events: unknown[]) {
    const res = await fetch(`${BASE}/api/mobile/sync/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Device-Id": deviceIdentifier },
      body: JSON.stringify({ events }),
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  }
  const statuses = (r: { body: any }) => (r.body?.results ?? []).map((x: any) => x.status);

  const fakePinHash = "$2a$10$QAplaceholderQAplaceholderQAplaceholderQAplaceholde";
  const employeeIds: string[] = [];
  const deviceIds: string[] = [];
  const activityIds: string[] = [];
  const profileIds: string[] = [];

  try {
    const teamRoleId = (await pool.query(`select id from team_roles where name = 'Team Member'`)).rows[0].id;
    const roleId = async (name: string) => (await pool.query(`select id from security_roles where name = $1`, [name])).rows[0].id;

    const admin = (
      await pool.query(
        `insert into employees (first_name, last_name, email, security_role_id, team_role_id, settings_pin_hash, is_active)
         values ('QA', $1, $2, $3, $4, $5, true) returning id, first_name, last_name`,
        [`Admin ${RUN_ID}`, `qa-stale-finish-admin-${RUN_ID}@test.local`, await roleId("Administrator"), teamRoleId, fakePinHash]
      )
    ).rows[0];
    employeeIds.push(admin.id);
    const adminToken = signSession({
      id: admin.id,
      firstName: admin.first_name,
      lastName: admin.last_name,
      securityRole: "Administrator",
      teamRole: "Team Member",
    });

    const jobA: string = (
      await pool.query(`insert into activities (name, is_active, minimum_duration_minutes) values ($1, true, 0) returning id`, [`QA SF Job A ${RUN_ID}`])
    ).rows[0].id;
    const jobB: string = (
      await pool.query(`insert into activities (name, is_active, minimum_duration_minutes) values ($1, true, 0) returning id`, [`QA SF Job B ${RUN_ID}`])
    ).rows[0].id;
    activityIds.push(jobA, jobB);

    // Work-end rounding: clockwise to 15 minutes. Work-start rounding stays off.
    const roundingProfile: string = (
      await pool.query(
        `insert into break_profiles (name, is_active, work_end_rounding_enabled, work_end_rounding_direction, work_end_rounding_interval_minutes)
         values ($1, true, true, 'clockwise', 15) returning id`,
        [`QA SF Rounding ${RUN_ID}`]
      )
    ).rows[0].id;
    profileIds.push(roundingProfile);

    async function setupWorker(label: string, profileId: string | null) {
      const e = (
        await pool.query(
          `insert into employees (first_name, last_name, email, security_role_id, team_role_id, settings_pin_hash, is_active, break_profile_id)
           values ('QA', $1, $2, $3, $4, $5, true, $6) returning id`,
          [`${label} ${RUN_ID}`, `qa-stale-finish-${label.toLowerCase()}-${RUN_ID}@test.local`, await roleId("Employee"), teamRoleId, fakePinHash, profileId]
        )
      ).rows[0];
      employeeIds.push(e.id);
      await pool.query(`insert into employee_activity_assignments (employee_id, activity_id) select $1, unnest($2::uuid[])`, [e.id, activityIds]);
      const deviceIdentifier = randomUUID();
      const deviceId: string = (
        await pool.query(`insert into devices (device_identifier, device_name, is_active) values ($1, $2, true) returning id`, [
          deviceIdentifier,
          `QA SF Device ${label} ${RUN_ID}`,
        ])
      ).rows[0].id;
      deviceIds.push(deviceId);
      await pool.query(`insert into device_assignments (device_id, employee_id) values ($1, $2)`, [deviceId, e.id]);
      let seq = 0;
      const ev = (eventType: string, occurredAtUtc: string, extra: Record<string, unknown> = {}) => ({
        clientEventId: randomUUID(),
        deviceSeq: ++seq,
        eventType,
        occurredAtUtc,
        ...extra,
      });
      // A recorded entry, inserted directly (an earlier shift, or the open one).
      const entry = async (
        type: "work" | "break",
        startedAt: string,
        endedAt: string | null,
        activityId: string | null = jobA,
        actualStartedAt: string | null = null
      ) =>
        (
          await pool.query(
            `insert into time_entries (employee_id, device_id, entry_type, activity_id, idempotency_key, started_at, actual_started_at, ended_at)
             values ($1, $2, $3, $4, gen_random_uuid(), $5, $6, $7) returning id`,
            [e.id, deviceId, type, type === "work" ? activityId : null, startedAt, actualStartedAt, endedAt]
          )
        ).rows[0].id as string;
      const get = async (id: string) =>
        (await pool.query(`select started_at, ended_at, actual_ended_at, deleted_at from time_entries where id = $1`, [id])).rows[0];
      const openCount = async () =>
        Number((await pool.query(`select count(*) from time_entries where employee_id = $1 and ended_at is null and deleted_at is null`, [e.id])).rows[0].count);
      const ledger = async (clientEventId: string) =>
        (await pool.query(`select processing_status, conflict_reason, time_entry_id from mobile_time_events where client_event_id = $1`, [clientEventId]))
          .rows[0];
      return { id: e.id, deviceIdentifier, ev, entry, get, openCount, ledger };
    }
    const conflictsList = async () =>
      ((await (await fetch(`${BASE}/api/mobile-sync/conflicts`, { headers: { Cookie: `labourlink_session=${adminToken}` } })).json()) as any)
        ?.conflicts ?? [];

    // A. Different days, work-end rounding on. Yesterday's shift was closed
    //    by the midnight cutoff; the phone's queued Finish Work for it syncs
    //    after today's shift started.
    {
      const w = await setupWorker("A", roundingProfile);
      const yesterday = await w.entry("work", at(10, 7), at(10, 23, 59));
      const today = await w.entry("work", at(11, 7), null);
      const stale = w.ev("end_day", at(10, 16, 30));
      const r = await sync(w.deviceIdentifier, [stale]);
      check(r.status === 200 && statuses(r)[0] === "permanent_conflict", "A: stale Finish Work is refused, not applied", r.body);
      const t = await w.get(today);
      check(t.ended_at === null && (await w.openCount()) === 1, "A: today's shift is still open (was closed 1 s after it started)", t);
      check(iso((await w.get(yesterday)).ended_at) === at(10, 23, 59), "A: yesterday's closed shift is unchanged");
      const l = await w.ledger(stale.clientEventId);
      check(l?.processing_status === "permanent_conflict" && /earlier shift/.test(l?.conflict_reason ?? ""), "A: recorded with a clear reason", l);
      check((await conflictsList()).some((c: any) => c.clientEventId === stale.clientEventId), "A: listed on Sync Conflicts");

      // Resending the same event changes nothing.
      const again = await sync(w.deviceIdentifier, [stale]);
      check(statuses(again)[0] === "permanent_conflict" && (await w.get(today)).ended_at === null, "A retry: still refused, today still open", again.body);

      // The phone's sync carries on: today's real Finish Work still applies, rounded.
      const real = w.ev("end_day", at(11, 15, 7));
      const r2 = await sync(w.deviceIdentifier, [real]);
      const t2 = await w.get(today);
      check(statuses(r2)[0] === "accepted", "A: the next Finish Work is accepted", r2.body);
      check(iso(t2.ended_at) === at(11, 15, 15) && iso(t2.actual_ended_at) === at(11, 15, 7), "A: and rounded 15:07 -> 15:15 as before", t2);
    }

    // B. Different days, no rounding. Previously a constraint error retried forever.
    {
      const w = await setupWorker("B", null);
      await w.entry("work", at(12, 7), at(12, 16, 0));
      const today = await w.entry("work", at(13, 7), null);
      const stale = w.ev("end_day", at(12, 16, 30));
      const r = await sync(w.deviceIdentifier, [stale]);
      check(r.status === 200 && statuses(r)[0] === "permanent_conflict", "B: refused as a conflict, not a retryable failure", r.body);
      check(/earlier shift/.test((await w.ledger(stale.clientEventId))?.conflict_reason ?? ""), "B: with the earlier-shift reason");
      check((await w.get(today)).ended_at === null, "B: today's shift is still open");
      const real = w.ev("end_day", at(13, 15, 7));
      const r2 = await sync(w.deviceIdentifier, [real]);
      check(statuses(r2)[0] === "accepted" && iso((await w.get(today)).ended_at) === at(13, 15, 7), "B: next Finish Work closes today exactly", r2.body);
    }

    // C. Same day, two shifts (morning shift ended, back for the afternoon).
    //    A delayed Finish Work from the morning arrives during the afternoon.
    {
      const w = await setupWorker("C", roundingProfile);
      const morning = await w.entry("work", at(15, 6), at(15, 10));
      const afternoon = await w.entry("work", at(15, 13), null, jobB);
      const stale = w.ev("end_day", at(15, 9, 52));
      const r = await sync(w.deviceIdentifier, [stale]);
      check(statuses(r)[0] === "permanent_conflict", "C: morning Finish Work is refused during the afternoon shift", r.body);
      check((await w.get(afternoon)).ended_at === null, "C: afternoon shift is still open");
      check(iso((await w.get(morning)).ended_at) === at(15, 10), "C: morning shift is unchanged");
    }

    // D1. Same shift, after a job switch: the Finish Work closes it, rounded.
    {
      const w = await setupWorker("D1", roundingProfile);
      await w.entry("work", at(16, 7), at(16, 10));
      const open = await w.entry("work", at(16, 10), null, jobB);
      const real = w.ev("end_day", at(16, 15, 7));
      const r = await sync(w.deviceIdentifier, [real]);
      const o = await w.get(open);
      check(statuses(r)[0] === "accepted" && iso(o.ended_at) === at(16, 15, 15), "D1: same-shift Finish Work closes and rounds", { r: r.body, o });
    }

    // D2. Same shift, Finish Work tapped before the open segment started
    //     (work 07:00, break 12:00-13:00, work from 13:00; Finish Work at
    //     12:50 synced late). It belongs to this shift, so it still closes it
    //     exactly as before this fix.
    {
      const w = await setupWorker("D2", roundingProfile);
      await w.entry("work", at(17, 7), at(17, 12));
      await w.entry("break", at(17, 12), at(17, 13));
      const open = await w.entry("work", at(17, 13), null);
      const r = await sync(w.deviceIdentifier, [w.ev("end_day", at(17, 12, 50))]);
      check(statuses(r)[0] === "accepted" && (await w.openCount()) === 0, "D2: in-shift Finish Work still closes it", r.body);
      check(iso((await w.get(open)).ended_at) === new Date(Date.parse(at(17, 13)) + 1000).toISOString(), "D2: at the same 1-second floor as before", await w.get(open));
    }

    // D3. Work-start rounding moved the start forward (tap 06:58 -> 07:00);
    //     a Finish Work at 06:59 is still this shift's.
    {
      const w = await setupWorker("D3", roundingProfile);
      const open = await w.entry("work", at(18, 7), null, jobA, at(18, 6, 58));
      const r = await sync(w.deviceIdentifier, [w.ev("end_day", at(18, 6, 59))]);
      check(statuses(r)[0] === "accepted" && (await w.get(open)).ended_at !== null, "D3: Finish Work after the raw start tap is this shift's", r.body);
      check(iso((await w.get(open)).ended_at) === new Date(Date.parse(at(18, 7)) + 1000).toISOString(), "D3: closed exactly as before", await w.get(open));
    }

    // F. The old shift was still open when work started on another phone, so
    //    the server joined them contiguously (06:00 on phone A, 13:00 on
    //    phone B). Phone A's queued Finish Work from 12:00 then syncs: it
    //    must not close the work phone B started.
    {
      const w = await setupWorker("F", roundingProfile);
      const otherPhone: string = (
        await pool.query(`insert into devices (device_identifier, device_name, is_active) values ($1, $2, true) returning id`, [
          randomUUID(),
          `QA SF Device F2 ${RUN_ID}`,
        ])
      ).rows[0].id;
      deviceIds.push(otherPhone);
      const morning = await w.entry("work", at(19, 6), at(19, 13));
      const afternoon = await w.entry("work", at(19, 13), null, jobB);
      await pool.query(`update time_entries set device_id = $2 where id = $1`, [afternoon, otherPhone]);
      const stale = w.ev("end_day", at(19, 12));
      const r = await sync(w.deviceIdentifier, [stale]);
      check(statuses(r)[0] === "permanent_conflict", "F: refused", r.body);
      check(/another phone/.test((await w.ledger(stale.clientEventId))?.conflict_reason ?? ""), "F: with the other-phone reason", await w.ledger(stale.clientEventId));
      check((await w.get(afternoon)).ended_at === null && iso((await w.get(morning)).ended_at) === at(19, 13), "F: both entries unchanged", [await w.get(morning), await w.get(afternoon)]);
    }

    // G. The open entry is supervisor-entered: still refused, with the manual
    //    entry guard's own message (unchanged by this fix).
    {
      const w = await setupWorker("G", roundingProfile);
      await w.entry("work", at(20, 6), at(20, 10));
      const manual = await w.entry("work", at(20, 13), null);
      await pool.query(`update time_entries set created_by_employee_id = $2, creation_reason = 'Forgot phone' where id = $1`, [manual, admin.id]);
      const stale = w.ev("end_day", at(20, 9, 30));
      const r = await sync(w.deviceIdentifier, [stale]);
      const l = await w.ledger(stale.clientEventId);
      check(statuses(r)[0] === "permanent_conflict" && !/earlier shift/.test(l?.conflict_reason ?? ""), "G: refused by the manual-entry guard", l);
      check((await w.get(manual)).ended_at === null, "G: the supervisor entry is untouched");
    }
  } finally {
    server.close();
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(`delete from mobile_time_events where device_id = any($1::uuid[])`, [deviceIds]);
      await client.query(`delete from device_sync_state where device_id = any($1::uuid[])`, [deviceIds]);
      await client.query(`delete from time_entries where employee_id = any($1::uuid[])`, [employeeIds]);
      await client.query(`delete from device_assignments where device_id = any($1::uuid[])`, [deviceIds]);
      await client.query(`delete from devices where id = any($1::uuid[])`, [deviceIds]);
      await client.query(`delete from employee_activity_assignments where employee_id = any($1::uuid[])`, [employeeIds]);
      await client.query(`delete from employees where id = any($1::uuid[])`, [employeeIds]);
      await client.query(`delete from activities where id = any($1::uuid[])`, [activityIds]);
      await client.query(`delete from break_profiles where id = any($1::uuid[])`, [profileIds]);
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

  console.log(`stale finish work: ${pass} passed, ${fail} failed`);
  await pool.end();
  if (fail > 0) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  await pool.end().catch(() => {});
  process.exit(1);
});

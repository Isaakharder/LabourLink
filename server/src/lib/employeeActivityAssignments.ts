// Direct employee → Job assignments (employee_activity_assignments, migration
// 067), which replaced Activity Groups. "Jobs" in the interface are
// `activities` here. An employee may use a Job while they have an open row
// for it (unassigned_at is null) AND the Job is active — see
// lib/activitySelection.ts, which applies that rule everywhere a Job is
// offered or accepted.
//
// Rows are closed, never deleted, so who assigned/removed a Job and when is
// kept, and the phone sync path can tell whether a Job was assigned at the
// moment an offline event happened.
import { PoolClient } from "pg";
import { lockEmployeeForManualEntry } from "./manualTimeEntries";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Shape check only (array of UUIDs, deduped). Existence and active status
// are checked inside the saving transaction (setEmployeeActivityAssignments)
// so a Job deactivated a moment earlier can't slip in.
export function parseActivityIds(raw: unknown): { activityIds: string[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: "activityIds must be a list" };
  if (!raw.every((id) => typeof id === "string" && UUID_RE.test(id))) {
    return { error: "One or more selected Jobs are invalid" };
  }
  return { activityIds: [...new Set(raw as string[])] };
}

export class ActivityAssignmentError extends Error {}

// A save was made from a form whose copy of the assignments is out of date:
// someone else changed them (in Edit Employee, Edit Job, or by deactivating
// an employee) after the form loaded. Nothing is saved; answer 409.
export class ActivityAssignmentConflictError extends Error {}
export const ASSIGNMENTS_CHANGED_CODE = "activity_assignments_changed";
export const EMPLOYEE_ASSIGNMENTS_CHANGED_MESSAGE =
  "This employee's Jobs were changed by someone else while this form was open. Nothing was saved. Close the form and open it again to see the current Jobs.";
export const JOB_ASSIGNMENTS_CHANGED_MESSAGE =
  "Employees for this Job were changed by someone else while this form was open. Nothing was saved. Reload the employee list and make your changes again.";

// Version of a set of open assignment rows: a hash of their ids. Adding an
// assignment inserts a row and removing one closes a row, and row ids are
// never reused, so ANY change to the set changes the version and it can
// never return to an earlier value. Used by both editors, so a form loaded
// before a change made through the other editor is refused, not applied.
// (No column or migration needed: it's derived from the canonical rows.)
export const ASSIGNMENTS_VERSION_SQL = "md5(coalesce(string_agg(eaa.id::text, ',' order by eaa.id), ''))";

type Queryable = Pick<PoolClient, "query">;

export async function employeeAssignmentsVersion(db: Queryable, employeeId: string): Promise<string> {
  const { rows } = await db.query<{ v: string }>(
    `select ${ASSIGNMENTS_VERSION_SQL} as v from employee_activity_assignments eaa
     where eaa.employee_id = $1 and eaa.unassigned_at is null`,
    [employeeId]
  );
  return rows[0].v;
}

export async function activityAssignmentsVersion(db: Queryable, activityId: string): Promise<string> {
  const { rows } = await db.query<{ v: string }>(
    `select ${ASSIGNMENTS_VERSION_SQL} as v from employee_activity_assignments eaa
     where eaa.activity_id = $1 and eaa.unassigned_at is null`,
    [activityId]
  );
  return rows[0].v;
}

export interface ActivityAssignmentChange {
  added: string[];
  removed: string[];
}

// Makes the employee's open assignments to ACTIVE Jobs exactly
// `activityIds` (an empty list means no Jobs, never "all Jobs"). Assignments
// to inactive Jobs are left as they are: they can't be added or chosen, but
// are kept so reactivating the Job gives it back. Must run inside the
// caller's transaction; takes the same per-employee advisory lock as every
// time-entry write, so it's serialized with concurrent edits of the same
// employee and with the employee's own work events. Throws
// ActivityAssignmentError (roll back, answer 400) for an unknown or inactive
// Job.
export async function setEmployeeActivityAssignments(
  client: PoolClient,
  employeeId: string,
  activityIds: string[],
  actorEmployeeId: string | null,
  // The version the form loaded (employee.activityAssignmentsVersion). When
  // given, the save is refused (ActivityAssignmentConflictError) if the
  // assignments changed since — checked under the lock, so it can't race.
  // Omitted only by clients from before Edit Job could assign employees;
  // they keep their previous behaviour.
  expectedVersion?: string | null
): Promise<ActivityAssignmentChange> {
  await lockEmployeeForManualEntry(client, employeeId);

  if (expectedVersion != null && (await employeeAssignmentsVersion(client, employeeId)) !== expectedVersion) {
    throw new ActivityAssignmentConflictError(EMPLOYEE_ASSIGNMENTS_CHANGED_MESSAGE);
  }

  if (activityIds.length) {
    // FOR SHARE: a concurrent deactivation of one of these Jobs waits for
    // this save instead of racing it.
    const { rows } = await client.query<{ id: string; name: string; is_active: boolean }>(
      "select id, name, is_active from activities where id = any($1::uuid[]) for share",
      [activityIds]
    );
    if (rows.length !== activityIds.length) {
      throw new ActivityAssignmentError("One or more selected Jobs no longer exist. Refresh and try again.");
    }
    const inactive = rows.filter((r) => !r.is_active).map((r) => r.name);
    if (inactive.length) {
      throw new ActivityAssignmentError(
        `${inactive.join(", ")} ${inactive.length === 1 ? "is" : "are"} inactive and can't be assigned. Refresh and try again.`
      );
    }
  }

  const { rows: current } = await client.query<{ activity_id: string }>(
    `select eaa.activity_id
     from employee_activity_assignments eaa
     join activities a on a.id = eaa.activity_id and a.is_active = true
     where eaa.employee_id = $1 and eaa.unassigned_at is null`,
    [employeeId]
  );
  const currentIds = new Set(current.map((r) => r.activity_id));
  const desired = new Set(activityIds);
  const removed = [...currentIds].filter((id) => !desired.has(id));
  const added = activityIds.filter((id) => !currentIds.has(id));

  if (removed.length) {
    await client.query(
      `update employee_activity_assignments
       set unassigned_at = greatest(now(), assigned_at), unassigned_by_employee_id = $3
       where employee_id = $1 and activity_id = any($2::uuid[]) and unassigned_at is null`,
      [employeeId, removed, actorEmployeeId]
    );
  }
  if (added.length) {
    await client.query(
      `insert into employee_activity_assignments (employee_id, activity_id, assigned_by_employee_id, source)
       select $1, unnest($2::uuid[]), $3, 'direct'
       on conflict (employee_id, activity_id) where unassigned_at is null do nothing`,
      [employeeId, added, actorEmployeeId]
    );
  }
  return { added, removed };
}

// Deactivating an employee ends every assignment (active and inactive Jobs
// alike), the same way it used to end their Activity Group assignments, so a
// reactivated employee starts with no Jobs until someone assigns them.
export async function closeAllEmployeeActivityAssignments(
  client: PoolClient,
  employeeId: string,
  actorEmployeeId: string | null
): Promise<void> {
  await client.query(
    `update employee_activity_assignments
     set unassigned_at = greatest(now(), assigned_at), unassigned_by_employee_id = $2
     where employee_id = $1 and unassigned_at is null`,
    [employeeId, actorEmployeeId]
  );
}

// Shape check for Edit Job's employee list (array of UUIDs, deduped,
// lower-cased so the per-employee lock key matches every other caller's).
export function parseEmployeeIds(raw: unknown): { employeeIds: string[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: "employeeIds must be a list" };
  if (!raw.every((id) => typeof id === "string" && UUID_RE.test(id))) {
    return { error: "One or more selected employees are invalid" };
  }
  return { employeeIds: [...new Set((raw as string[]).map((id) => id.toLowerCase()))] };
}

export interface EmployeeAssignmentChange {
  added: string[];
  removed: string[];
}

// The employees currently assigned to a Job (open rows), any status.
async function openEmployeeIdsForActivity(db: Queryable, activityId: string): Promise<string[]> {
  const { rows } = await db.query<{ employee_id: string }>(
    `select employee_id from employee_activity_assignments where activity_id = $1 and unassigned_at is null`,
    [activityId]
  );
  return rows.map((r) => r.employee_id);
}

// Takes the same per-employee lock as lockEmployeeForManualEntry for each
// employee, always in one (sorted) order so two Job saves can't deadlock.
async function lockEmployees(client: PoolClient, employeeIds: string[]): Promise<void> {
  const ids = [...new Set(employeeIds.map((id) => id.toLowerCase()))].sort();
  if (!ids.length) return;
  await client.query("select pg_advisory_xact_lock(hashtext(id::text)) from unnest($1::uuid[]) as id", [ids]);
}

// Lock phase of Edit Job's save. Must run inside the caller's transaction
// BEFORE the Job row is locked or updated: it takes the per-employee locks
// (the same ones Edit Employee and every phone/time-entry write take first)
// for every employee whose assignment to this Job could change, then the Job
// row. That is the same order Edit Employee uses (employee lock, then the
// Job rows), so the two editors serialize instead of deadlocking.
//
// Throws ActivityAssignmentConflictError if the Job's assignments are no
// longer at expectedVersion. Returns the employees that must be added and
// removed; apply them with applyActivityEmployeeAssignments.
export async function lockActivityEmployeeAssignments(
  client: PoolClient,
  activityId: string,
  employeeIds: string[],
  expectedVersion: string
): Promise<EmployeeAssignmentChange> {
  // Cheap pre-check, and the set of employees to lock: everyone wanted plus
  // everyone currently assigned.
  if ((await activityAssignmentsVersion(client, activityId)) !== expectedVersion) {
    throw new ActivityAssignmentConflictError(JOB_ASSIGNMENTS_CHANGED_MESSAGE);
  }
  const before = await openEmployeeIdsForActivity(client, activityId);
  await lockEmployees(client, [...employeeIds, ...before]);
  await client.query("select id from activities where id = $1 for update", [activityId]);

  // Re-check under the locks. If anything changed between the pre-check and
  // here (e.g. Edit Employee added someone not in the locked set), the
  // version no longer matches and nothing is saved. If it still matches,
  // the open set is exactly `before`, all of whom are locked.
  if ((await activityAssignmentsVersion(client, activityId)) !== expectedVersion) {
    throw new ActivityAssignmentConflictError(JOB_ASSIGNMENTS_CHANGED_MESSAGE);
  }

  if (employeeIds.length) {
    const { rows } = await client.query<{ id: string }>("select id from employees where id = any($1::uuid[])", [employeeIds]);
    if (rows.length !== employeeIds.length) {
      throw new ActivityAssignmentError("One or more selected employees no longer exist. Refresh and try again.");
    }
  }

  const current = new Set(before);
  const desired = new Set(employeeIds);
  return {
    added: employeeIds.filter((id) => !current.has(id)),
    removed: before.filter((id) => !desired.has(id)),
  };
}

// Apply phase of Edit Job's save: grants this Job to `added` and ends only
// this Job's assignment for `removed`. Every other Job of those employees is
// untouched, and nothing about their time entries (past or in progress)
// changes: an assignment only decides which Jobs can be STARTED.
export async function applyActivityEmployeeAssignments(
  client: PoolClient,
  activityId: string,
  change: EmployeeAssignmentChange,
  actorEmployeeId: string | null
): Promise<void> {
  if (change.removed.length) {
    await client.query(
      `update employee_activity_assignments
       set unassigned_at = greatest(now(), assigned_at), unassigned_by_employee_id = $3
       where activity_id = $1 and employee_id = any($2::uuid[]) and unassigned_at is null`,
      [activityId, change.removed, actorEmployeeId]
    );
  }
  if (change.added.length) {
    await client.query(
      `insert into employee_activity_assignments (employee_id, activity_id, assigned_by_employee_id, source)
       select unnest($2::uuid[]), $1, $3, 'direct'
       on conflict (employee_id, activity_id) where unassigned_at is null do nothing`,
      [activityId, change.added, actorEmployeeId]
    );
  }
}

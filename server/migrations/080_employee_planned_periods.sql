-- Employment Timeline: future employment / work-permit planning periods.
--
-- Lets an Administrator plan a returning employee or a permit renewal (say,
-- next season) WITHOUT touching the confirmed dates on the employee record:
--   Employment Start Date / Work Permit Expiry Date / End Different Date
--   (employees.start_date / work_permit_expiry_date / employment_end_date)
-- stay exactly as they are, and so does the one planned vacation (069).
--
-- Planning only. Nothing reads these rows except the Employees Directory
-- form, the Employment Timeline (graph, table, CSV, PDF, print) and their
-- shared API. Saving a plan, or a plan's dates arriving, never activates or
-- deactivates anyone, never changes phone pairing/access, Jobs or break
-- profiles, and never creates or changes time entries, payroll or a work
-- permit's approval. There is no automatic promotion into confirmed
-- employment: a plan stays "Planned" until someone edits or removes it.
--
-- Deliberately a NEW table, not employee_employment_periods (050):
--   * that table's rows are the historical record of what the timeline showed
--     before 068 (kept for rollback), and their meaning is "confirmed
--     employment", not "a plan";
--   * its EXCLUDE constraint forbids overlapping periods, but a planned
--     renewal may legitimately overlap the current confirmed period and
--     other plans (overlaps are flagged in the UI, never merged or moved).
--
-- Dates are plain `date` columns (no time of day, no time zone), like every
-- other employment date. Both are required; the end may not precede the
-- start (one-day periods are allowed). The same employee can't have two
-- plans with identical dates (a duplicate), enforced here as well as by the
-- API.
--
-- version: bumped on every edit. The API derives a per-employee token from
-- (id, version) of all of an employee's plans; a save made from a stale
-- form (someone else added, edited or removed a plan meanwhile) is refused
-- with 409 instead of silently overwriting the other person's change.
--
-- Additive and safe to apply while the previous application version is
-- running: two new tables it never reads or writes. No existing row is
-- changed and nothing is backfilled (no plans are invented).

create table employee_planned_periods (
  id uuid primary key default gen_random_uuid(),
  employee_id uuid not null references employees(id) on delete cascade,
  start_date date not null,
  end_date date not null,
  version integer not null default 1,
  created_by_employee_id uuid references employees(id) on delete set null,
  updated_by_employee_id uuid references employees(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint chk_employee_planned_periods_end_after_start check (end_date >= start_date),
  constraint uq_employee_planned_periods_dates unique (employee_id, start_date, end_date)
);

create index idx_employee_planned_periods_employee on employee_planned_periods(employee_id, start_date);

comment on table employee_planned_periods is
  'Planned (not confirmed) future employment / work-permit periods. Planning only: never changes employee dates, status, access, time entries or payroll.';

-- Audit trail of every add / edit / removal, with full before/after values.
-- Outlives the plan itself (on delete set null), like 050's period history.
create table employee_planned_period_history (
  id uuid primary key default gen_random_uuid(),
  planned_period_id uuid references employee_planned_periods(id) on delete set null,
  employee_id uuid not null references employees(id) on delete cascade,
  change_type text not null check (change_type in ('created', 'updated', 'deleted')),
  old_value jsonb,
  new_value jsonb,
  changed_by_employee_id uuid references employees(id) on delete set null,
  changed_at timestamptz not null default now()
);

create index idx_employee_planned_period_history_employee on employee_planned_period_history(employee_id, changed_at desc);

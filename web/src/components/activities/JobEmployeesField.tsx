import { useId, useMemo, useState } from "react";

// One employee as GET /api/activities/:id/employees returns it.
export interface JobEmployeeOption {
  id: string;
  firstName: string;
  lastName: string;
  employeeNumber: string | null;
  isActive: boolean;
  assigned: boolean;
}

export function employeeDisplayName(e: { firstName: string; lastName: string }): string {
  return `${e.firstName} ${e.lastName}`.trim();
}

export function byEmployeeName(a: JobEmployeeOption, b: JobEmployeeOption): number {
  return (
    employeeDisplayName(a).localeCompare(employeeDisplayName(b), undefined, { sensitivity: "base", numeric: true }) ||
    a.id.localeCompare(b.id)
  );
}

export function employeesSelectedLabel(count: number): string {
  if (count === 0) return "No employees selected";
  return `${count} employee${count === 1 ? "" : "s"} selected`;
}

interface JobEmployeesFieldProps {
  // Every employee (active and inactive), or null while loading.
  employees: JobEmployeeOption[] | null;
  loadError: string | null;
  onRetry: () => void;
  selectedIds: Set<string>;
  onChange: (next: Set<string>) => void;
  disabled?: boolean;
  error?: string;
}

// Edit Job's "Assigned employees": the same assignments as the Employee
// form's Jobs section, seen from the Job's side. Checked = this employee can
// choose this Job. Nothing checked means nobody, never everybody. Selections
// hidden by the search or by "Include inactive" are kept and saved.
export function JobEmployeesField({ employees, loadError, onRetry, selectedIds, onChange, disabled, error }: JobEmployeesFieldProps) {
  const [search, setSearch] = useState("");
  const [includeInactive, setIncludeInactive] = useState(false);
  const listId = useId();

  const sorted = useMemo(() => (employees ? [...employees].sort(byEmployeeName) : null), [employees]);
  const query = search.trim().toLowerCase();
  const shown = useMemo(() => (sorted ?? []).filter((e) => includeInactive || e.isActive), [sorted, includeInactive]);
  const visible = useMemo(
    () =>
      query
        ? shown.filter(
            (e) => employeeDisplayName(e).toLowerCase().includes(query) || (e.employeeNumber ?? "").toLowerCase().includes(query)
          )
        : shown,
    [shown, query]
  );

  const visibleIds = useMemo(() => new Set(visible.map((e) => e.id)), [visible]);
  const hiddenSelected = [...selectedIds].filter((id) => !visibleIds.has(id)).length;
  const inactiveCount = (sorted ?? []).filter((e) => !e.isActive).length;
  const hiddenInactiveSelected = includeInactive ? 0 : (sorted ?? []).filter((e) => !e.isActive && selectedIds.has(e.id)).length;

  function toggle(id: string) {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  }

  function setVisible(checked: boolean) {
    const next = new Set(selectedIds);
    for (const e of visible) {
      if (checked) next.add(e.id);
      else next.delete(e.id);
    }
    onChange(next);
  }

  const allVisibleChecked = visible.length > 0 && visible.every((e) => selectedIds.has(e.id));
  const noneVisibleChecked = visible.every((e) => !selectedIds.has(e.id));

  return (
    <fieldset className="employee-jobs job-employees" disabled={disabled}>
      <legend>Assigned employees</legend>
      <p className="field-hint">
        Checked employees can choose this Job on their phone and in Inputs. Unchecking someone removes only this Job from
        them: their other Jobs, their time entries and any work in progress are not changed.
      </p>

      {loadError ? (
        <div className="job-employees-load-error" role="alert">
          <p className="error-text">{loadError}</p>
          <button type="button" onClick={onRetry}>
            Try again
          </button>
        </div>
      ) : !sorted ? (
        <p aria-live="polite">Loading employees...</p>
      ) : sorted.length === 0 ? (
        <p className="placeholder-page">No employees exist yet — add them under Employees.</p>
      ) : (
        <>
          <div className="employee-jobs-toolbar">
            <input
              type="search"
              placeholder="Search employees"
              aria-label="Search employees"
              aria-controls={listId}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <button type="button" onClick={() => setVisible(true)} disabled={visible.length === 0 || allVisibleChecked}>
              Select all visible
            </button>
            <button type="button" onClick={() => setVisible(false)} disabled={noneVisibleChecked}>
              Clear all visible
            </button>
          </div>
          <label className="job-employees-inactive-toggle">
            <input type="checkbox" checked={includeInactive} onChange={(e) => setIncludeInactive(e.target.checked)} />
            Include inactive employees{inactiveCount > 0 ? ` (${inactiveCount})` : ""}
          </label>
          <p className="employee-jobs-count" aria-live="polite">
            <strong>{employeesSelectedLabel(selectedIds.size)}</strong>
            {visible.length !== sorted.length ? ` · showing ${visible.length} of ${sorted.length}` : ""}
            {hiddenSelected > 0 ? ` · ${hiddenSelected} selected not shown` : ""}
            {hiddenInactiveSelected > 0
              ? ` (${hiddenInactiveSelected} inactive employee${hiddenInactiveSelected === 1 ? "" : "s"} kept)`
              : ""}
          </p>
          <div className="job-employees-list" id={listId} role="group" aria-label="Employees">
            {visible.length === 0 ? (
              <p className="employee-jobs-empty">
                {query ? `No employees match “${search.trim()}”.` : "No active employees."}
                {!includeInactive && inactiveCount > 0 ? " Turn on “Include inactive employees” to see inactive ones." : ""}
              </p>
            ) : (
              visible.map((e) => (
                <label key={e.id} className="job-employees-item">
                  <input type="checkbox" checked={selectedIds.has(e.id)} onChange={() => toggle(e.id)} />
                  <span className="job-employees-name">{employeeDisplayName(e)}</span>
                  {e.employeeNumber && <span className="job-employees-number">#{e.employeeNumber}</span>}
                  {!e.isActive && <span className="status-pill status-inactive">Inactive</span>}
                </label>
              ))
            )}
          </div>
        </>
      )}
      {error && <span className="field-error">{error}</span>}
    </fieldset>
  );
}

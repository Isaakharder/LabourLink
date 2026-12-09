import { FormEvent, useCallback, useEffect, useState } from "react";
import { Modal } from "../ui/Modal";
import { api, ApiError } from "../../lib/api";
import {
  Activity,
  ActivityQuestionDraft,
  DENSITY_SOURCES,
  DENSITY_SOURCE_LABELS,
  DENSITY_SOURCE_SPEED_UNIT,
  DensitySource,
  ProductivityMetric,
  SPEED_UNIT_SUGGESTIONS,
} from "../../lib/activityTypes";
import { QuestionsEditor, serializeQuestionDrafts, toQuestionDrafts } from "./QuestionsEditor";
import { JobEmployeeOption, JobEmployeesField } from "./JobEmployeesField";

// The server's code for "assignments changed since this form loaded" (409).
const ASSIGNMENTS_CHANGED_CODE = "activity_assignments_changed";

interface JobEmployeesResponse {
  employees: JobEmployeeOption[];
  assignmentsVersion: string;
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((id) => b.has(id));
}

interface ActivityFormModalProps {
  activity: Activity | null; // null = create mode
  onClose: () => void;
  onSaved: () => void;
}

interface FormState {
  name: string;
  normalSpeed: string;
  speedUnit: string;
  minimumDurationMinutes: string;
  isActive: boolean;
  densitySource: "" | DensitySource;
  productivityMetric: ProductivityMetric;
  scaleNormalKgPerHour: string;
}

function toFormState(activity: Activity | null): FormState {
  return {
    name: activity?.name ?? "",
    normalSpeed: activity?.normalSpeed != null ? String(activity.normalSpeed) : "",
    speedUnit: activity?.speedUnit ?? "",
    minimumDurationMinutes: activity ? String(activity.minimumDurationMinutes) : "0",
    isActive: activity?.isActive ?? true,
    densitySource: activity?.densitySource ?? "",
    productivityMetric: activity?.productivityMetric ?? "density",
    scaleNormalKgPerHour: activity?.scaleNormalKgPerHour != null ? String(activity.scaleNormalKgPerHour) : "",
  };
}

export function ActivityFormModal({ activity, onClose, onSaved }: ActivityFormModalProps) {
  const isEdit = Boolean(activity);
  const [form, setForm] = useState<FormState>(() => toFormState(activity));
  const [questions, setQuestions] = useState<ActivityQuestionDraft[]>(() => toQuestionDrafts(activity?.questions ?? []));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Assigned employees (Edit Job only): the complete employee list, who has
  // this Job when the form opened (initialAssigned), the current checkboxes
  // (assigned) and the version to send back with a change.
  const [jobEmployees, setJobEmployees] = useState<JobEmployeeOption[] | null>(null);
  const [employeesLoadError, setEmployeesLoadError] = useState<string | null>(null);
  const [initialAssigned, setInitialAssigned] = useState<Set<string>>(new Set());
  const [assigned, setAssigned] = useState<Set<string>>(new Set());
  const [assignmentsVersion, setAssignmentsVersion] = useState<string | null>(null);
  const [assignmentConflict, setAssignmentConflict] = useState(false);

  const activityId = activity?.id ?? null;
  const loadEmployees = useCallback(() => {
    if (!activityId) return;
    setJobEmployees(null);
    setEmployeesLoadError(null);
    api<JobEmployeesResponse>(`/api/activities/${activityId}/employees`)
      .then((res) => {
        if (!res || !Array.isArray(res.employees) || typeof res.assignmentsVersion !== "string") {
          throw new Error("bad response");
        }
        const current = new Set(res.employees.filter((e) => e.assigned).map((e) => e.id));
        setJobEmployees(res.employees);
        setInitialAssigned(current);
        setAssigned(new Set(current));
        setAssignmentsVersion(res.assignmentsVersion);
        setAssignmentConflict(false);
      })
      // Never treated as "nobody assigned": Save stays disabled until the
      // list has loaded, so a failed load can't clear anyone's assignment.
      .catch((err) =>
        setEmployeesLoadError(
          err instanceof ApiError ? `Could not load employees: ${err.message}` : "Could not load employees for this Job."
        )
      );
  }, [activityId]);
  useEffect(loadEmployees, [loadEmployees]);

  const employeesReady = !isEdit || (jobEmployees !== null && assignmentsVersion !== null);

  function set<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  // A density source forces its matching speed unit — never form.speedUnit
  // directly, so opening the form for an activity saved before this
  // enforcement existed (e.g. Stems + plants/hour) immediately shows, and
  // would save, the corrected unit rather than perpetuating the mismatch.
  // form.speedUnit itself is left untouched by density source changes, so
  // switching Density source back to None restores whatever free-text unit
  // was there before.
  const effectiveSpeedUnit = form.densitySource ? DENSITY_SOURCE_SPEED_UNIT[form.densitySource] : form.speedUnit;

  function validate(): boolean {
    const next: Record<string, string> = {};
    if (!form.name.trim()) next.name = "Job name is required";
    if (form.normalSpeed.trim()) {
      const n = Number(form.normalSpeed);
      if (!Number.isFinite(n) || n <= 0) next.normalSpeed = "Normal speed must be greater than 0";
    }
    if (form.scaleNormalKgPerHour.trim()) {
      const n = Number(form.scaleNormalKgPerHour);
      if (!Number.isFinite(n) || n <= 0) next.scaleNormalKgPerHour = "Normal speed must be greater than 0";
    }
    const duration = Number(form.minimumDurationMinutes);
    if (form.minimumDurationMinutes.trim() === "" || !Number.isInteger(duration) || duration < 0) {
      next.minimumDurationMinutes = "Minimum duration must be zero or greater";
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting || !employeesReady) return;
    setSubmitError(null);
    if (!validate()) return;

    setSubmitting(true);
    try {
      const payload = {
        name: form.name.trim(),
        normalSpeed: form.normalSpeed.trim() ? Number(form.normalSpeed) : null,
        speedUnit: effectiveSpeedUnit.trim() || null,
        densitySource: form.densitySource || null,
        productivityMetric: form.productivityMetric,
        scaleNormalKgPerHour: form.scaleNormalKgPerHour.trim() ? Number(form.scaleNormalKgPerHour) : null,
        minimumDurationMinutes: Number(form.minimumDurationMinutes),
        isActive: form.isActive,
        // Sent as a complete list every save (create or edit), including
        // when empty — the server treats an empty array as "no questions,"
        // distinct from the field being absent (see PATCH /api/activities/
        // :id, which leaves the question list untouched if omitted
        // entirely; this modal always has an opinion, so it's always sent).
        questions: serializeQuestionDrafts(questions),
        // Assigned employees, only when changed here: the complete list
        // (including selections hidden by the search or the inactive
        // filter; empty = nobody) with the version it was loaded at, saved
        // in the same transaction as everything above. Left out when
        // unchanged, so a settings-only save never touches assignments.
        ...(isEdit && !sameSet(assigned, initialAssigned)
          ? { employeeIds: [...assigned], assignmentsVersion }
          : {}),
      };

      if (isEdit) {
        await api(`/api/activities/${activity!.id}`, { method: "PATCH", body: JSON.stringify(payload) });
      } else {
        await api("/api/activities", { method: "POST", body: JSON.stringify(payload) });
      }
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.code === ASSIGNMENTS_CHANGED_CODE) {
        setAssignmentConflict(true);
        setSubmitError(err.message);
      } else if (err instanceof ApiError && err.errors) {
        setErrors(err.errors);
      } else if (err instanceof ApiError) {
        setSubmitError(err.message);
      } else {
        setSubmitError("Something went wrong saving this job");
      }
      setSubmitting(false);
    }
  }

  return (
    <Modal
      title={isEdit ? "Edit Job" : "Add Job"}
      onClose={onClose}
      wide
      footer={
        <div className="employee-form-actions job-form-footer">
          {isEdit && !employeesReady && !employeesLoadError && <span className="field-hint">Loading employees...</span>}
          <button type="button" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button type="submit" form="job-form" className="employee-form-save" disabled={submitting || !employeesReady}>
            {submitting ? "Saving..." : "Save"}
          </button>
        </div>
      }
    >
      <form id="job-form" onSubmit={handleSubmit} className="employee-form" noValidate>
        {submitError && (
          <div className="error-text" role="alert">
            {submitError}
            {assignmentConflict && (
              <>
                {" "}
                <button type="button" onClick={loadEmployees}>
                  Reload employees
                </button>
              </>
            )}
          </div>
        )}

        <section className="employee-form-section">
          <div className="employee-form-grid">
            <label>
              Job name *
              <input type="text" value={form.name} onChange={(e) => set("name", e.target.value)} required />
              {errors.name && <span className="field-error">{errors.name}</span>}
            </label>
            <label>
              Normal speed
              <input
                type="number"
                step="any"
                min="0"
                value={form.normalSpeed}
                onChange={(e) => set("normalSpeed", e.target.value)}
                placeholder="e.g. 300"
              />
              {errors.normalSpeed && <span className="field-error">{errors.normalSpeed}</span>}
            </label>
            <label>
              Speed unit
              {form.densitySource ? (
                <input type="text" value={effectiveSpeedUnit} readOnly disabled />
              ) : (
                <input
                  type="text"
                  list="speed-unit-suggestions"
                  value={form.speedUnit}
                  onChange={(e) => set("speedUnit", e.target.value)}
                  placeholder="e.g. kg/hour"
                />
              )}
              <datalist id="speed-unit-suggestions">
                {SPEED_UNIT_SUGGESTIONS.map((u) => (
                  <option key={u} value={u} />
                ))}
              </datalist>
              {form.densitySource && (
                <span className="field-hint">Set automatically to match the density source.</span>
              )}
            </label>
            <label>
              Density source
              <select
                value={form.densitySource}
                onChange={(e) => set("densitySource", e.target.value as "" | DensitySource)}
              >
                <option value="">None</option>
                {DENSITY_SOURCES.map((d) => (
                  <option key={d} value={d}>
                    {DENSITY_SOURCE_LABELS[d]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Productivity shown
              <select
                value={form.productivityMetric}
                onChange={(e) => set("productivityMetric", e.target.value as ProductivityMetric)}
              >
                <option value="density">
                  {form.densitySource ? `${DENSITY_SOURCE_LABELS[form.densitySource]}/hour (row counts)` : "Normal speed (no kg)"}
                </option>
                <option value="scale_kg">Kilograms/hour (from LabourLink Scale)</option>
              </select>
              <span className="field-hint">
                {form.productivityMetric === "scale_kg"
                  ? "Dashboard and TV show kg/hour: weighed, credited bins divided by the picking time matched to those bins. Inputs, Reports and row progress keep using the density source."
                  : "Dashboard and TV show the row-count speed, as before."}
              </span>
            </label>
            {form.productivityMetric === "scale_kg" && (
              <label>
                Normal speed (kg/hour)
                <input
                  type="number"
                  step="any"
                  min="0"
                  value={form.scaleNormalKgPerHour}
                  onChange={(e) => set("scaleNormalKgPerHour", e.target.value)}
                  placeholder="e.g. 150"
                />
                <span className="field-hint">The TV target for kg/hour. The normal speed above stays the row-count target.</span>
                {errors.scaleNormalKgPerHour && <span className="field-error">{errors.scaleNormalKgPerHour}</span>}
              </label>
            )}
            <label>
              Minimum duration (minutes) *
              <input
                type="number"
                step="1"
                min="0"
                value={form.minimumDurationMinutes}
                onChange={(e) => set("minimumDurationMinutes", e.target.value)}
                required
              />
              {errors.minimumDurationMinutes && (
                <span className="field-error">{errors.minimumDurationMinutes}</span>
              )}
            </label>
            <label className="employee-form-checkbox">
              <input type="checkbox" checked={form.isActive} onChange={(e) => set("isActive", e.target.checked)} />
              Active
            </label>
          </div>
        </section>

        <QuestionsEditor questions={questions} onChange={setQuestions} error={errors.questions} />

        {isEdit ? (
          <section className="employee-form-section">
            <JobEmployeesField
              employees={jobEmployees}
              loadError={employeesLoadError}
              onRetry={loadEmployees}
              selectedIds={assigned}
              onChange={setAssigned}
              disabled={submitting}
              error={errors.employeeIds}
            />
          </section>
        ) : (
          <p className="field-hint">You can assign employees to this Job after it is saved (Edit Job).</p>
        )}
      </form>
    </Modal>
  );
}

// @vitest-environment jsdom
//
// Reproduces and locks in the fix for the reported "Density source: Stems /
// Speed unit: plants/hour" invalid configuration on the Edit/Add Activity
// form: the Speed unit field must be derived from and locked to Density
// source whenever one is selected (never independently editable), and must
// immediately show the CORRECTED unit — not the stale saved value — when
// opening an activity that was saved with a mismatch before this check
// existed. Same mocking convention as RowCompletionReviewModal.test.tsx.
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, waitFor } from "@testing-library/react";
import { ActivityFormModal } from "./ActivityFormModal";
import { Activity } from "../../lib/activityTypes";

const apiMock = vi.fn();
vi.mock("../../lib/api", () => {
  class ApiError extends Error {
    status: number;
    errors?: Record<string, string>;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  }
  return {
    ApiError,
    api: (...args: unknown[]) => apiMock(...args),
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// Edit Job first loads its employee list (Assigned employees); Save stays
// disabled until it has. These tests are about other fields, so: nobody.
function mockApi(saveResult: unknown = {}) {
  apiMock.mockImplementation((path: string, options?: { method?: string }) =>
    !options?.method && path.endsWith("/employees")
      ? Promise.resolve({ employees: [], assignmentsVersion: "v0" })
      : Promise.resolve(saveResult)
  );
}
beforeEach(() => mockApi());
const saveCalls = () => apiMock.mock.calls.filter((c) => (c[1] as { method?: string } | undefined)?.method);
const saveEnabled = () => waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());

function activity(overrides: Partial<Activity> = {}): Activity {
  return {
    id: "activity-1",
    name: "Winding & Pruning",
    normalSpeed: 500,
    speedUnit: "plants/hour",
    minimumDurationMinutes: 0,
    isActive: true,
    densitySource: null,
    assignedEmployeeCount: 0,
    updatedAt: "2026-08-17T00:00:00.000Z",
    questions: [],
    ...overrides,
  };
}

describe("ActivityFormModal — density source / speed unit consistency", () => {
  it("locks the Speed unit field to plants/hour once Plants is selected as the density source", async () => {
    render(<ActivityFormModal activity={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    const user = userEvent.setup();

    await user.selectOptions(screen.getByRole("combobox", { name: /density source/i }), "plants");

    const speedUnitInput = screen.getByLabelText(/speed unit/i) as HTMLInputElement;
    expect(speedUnitInput).toHaveValue("plants/hour");
    expect(speedUnitInput).toBeDisabled();
  });

  it("switches the locked Speed unit to stems/hour when Stems is selected instead", async () => {
    render(<ActivityFormModal activity={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    const user = userEvent.setup();

    await user.selectOptions(screen.getByRole("combobox", { name: /density source/i }), "stems");

    expect(screen.getByLabelText(/speed unit/i)).toHaveValue("stems/hour");
  });

  it("opening an activity already saved with a mismatch (Stems + plants/hour) immediately shows the CORRECTED stems/hour, not the stale saved value", () => {
    render(
      <ActivityFormModal
        activity={activity({ densitySource: "stems", speedUnit: "plants/hour" })}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />
    );
    const speedUnitInput = screen.getByLabelText(/speed unit/i) as HTMLInputElement;
    expect(speedUnitInput).toHaveValue("stems/hour");
    expect(speedUnitInput).toBeDisabled();
  });

  it("submits the derived stems/hour unit (not the stale plants/hour) when saving an already-mismatched activity untouched", async () => {
    mockApi({ activity: activity() });
    render(
      <ActivityFormModal
        activity={activity({ densitySource: "stems", speedUnit: "plants/hour" })}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />
    );
    const user = userEvent.setup();
    await saveEnabled();
    await user.click(screen.getByRole("button", { name: /save/i }));

    expect(saveCalls()).toHaveLength(1);
    const [, options] = saveCalls()[0];
    const body = JSON.parse((options as { body: string }).body);
    expect(body.speedUnit).toBe("stems/hour");
    expect(body.densitySource).toBe("stems");
  });

  it("restores free-text editing of Speed unit when Density source is cleared back to None", async () => {
    render(
      <ActivityFormModal activity={activity({ densitySource: "plants", speedUnit: "plants/hour" })} onClose={vi.fn()} onSaved={vi.fn()} />
    );
    const user = userEvent.setup();

    await user.selectOptions(screen.getByRole("combobox", { name: /density source/i }), "");

    const speedUnitInput = screen.getByLabelText(/speed unit/i) as HTMLInputElement;
    expect(speedUnitInput).not.toBeDisabled();
    await user.clear(speedUnitInput);
    await user.type(speedUnitInput, "kg/hour");
    expect(speedUnitInput).toHaveValue("kg/hour");
  });
});

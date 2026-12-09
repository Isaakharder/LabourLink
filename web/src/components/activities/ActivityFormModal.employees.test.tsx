// @vitest-environment jsdom
//
// Edit Job → Assigned employees: the same employee → Job assignments as the
// Employee form's Jobs section, edited from the Job's side. Existing
// assignments preselected; adding/removing; search and Select/Clear all
// visible that keep hidden selections; inactive employees labelled and
// behind "Include inactive", with hidden inactive assignments preserved; the
// complete list (more than one API page's worth); empty selection = nobody;
// Cancel saves nothing; a failed load never becomes "nobody" (Save stays
// disabled); a conflict (409) is shown with a reload; unchanged assignments
// aren't sent at all. Fictional names only.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityFormModal } from "./ActivityFormModal";
import { Activity } from "../../lib/activityTypes";
import { JobEmployeeOption } from "./JobEmployeesField";

const apiMock = vi.fn();
vi.mock("../../lib/api", () => {
  class ApiError extends Error {
    status: number;
    errors?: Record<string, string>;
    code?: string;
    constructor(status: number, message: string, errors?: Record<string, string>, code?: string) {
      super(message);
      this.status = status;
      this.errors = errors;
      this.code = code;
    }
  }
  return { ApiError, api: (...args: unknown[]) => apiMock(...args) };
});
const { ApiError } = await import("../../lib/api");

const job: Activity = {
  id: "job-1",
  name: "Leaf Picking",
  normalSpeed: null,
  speedUnit: null,
  minimumDurationMinutes: 0,
  isActive: true,
  densitySource: null,
  assignedEmployeeCount: 2,
  updatedAt: "2026-12-01T00:00:00.000Z",
  questions: [],
};

function emp(id: string, firstName: string, lastName: string, assigned = false, isActive = true, employeeNumber: string | null = null): JobEmployeeOption {
  return { id, firstName, lastName, employeeNumber, isActive, assigned };
}

let employees: JobEmployeeOption[];
let loadResult: "ok" | "fail" | "bad";
let saveResult: { status: number; message: string; code?: string; errors?: Record<string, string> } | null;
let version: string;

beforeEach(() => {
  employees = [
    emp("e-zoe", "Zoe", "Quill", true),
    emp("e-ana", "Ana", "Brightwater", true),
    emp("e-max", "Max", "Fernhollow"),
    emp("e-lia", "Lia", "Stonefield"),
    emp("e-old", "Otto", "Oldmere", true, false),
    emp("e-ret", "Rita", "Retired", false, false),
  ];
  loadResult = "ok";
  saveResult = null;
  version = "v1";
  apiMock.mockImplementation((path: string, options?: { method?: string; body?: string }) => {
    if (!options?.method && path === "/api/activities/job-1/employees") {
      if (loadResult === "fail") return Promise.reject(new ApiError(500, "Internal server error"));
      if (loadResult === "bad") return Promise.resolve(undefined);
      return Promise.resolve({ employees, assignmentsVersion: version });
    }
    if (options?.method === "PATCH") {
      if (saveResult) return Promise.reject(new ApiError(saveResult.status, saveResult.message, saveResult.errors, saveResult.code));
      return Promise.resolve({ activity: job });
    }
    return Promise.reject(new Error(`Unhandled api() call: ${path}`));
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const list = () => screen.getByRole("group", { name: "Employees" });
const box = (name: RegExp | string) => within(list()).getByRole("checkbox", { name });
const shown = () => within(list()).queryAllByRole("checkbox").map((c) => c.closest("label")!.querySelector(".job-employees-name")!.textContent);
const countText = () => screen.getByText(/employees? selected/).closest("p")!.textContent;
const patches = () => apiMock.mock.calls.filter((c) => (c[1] as { method?: string } | undefined)?.method === "PATCH");
const lastBody = () => JSON.parse((patches()[patches().length - 1][1] as { body: string }).body);
const saveButton = () => screen.getByRole("button", { name: "Save" });

async function open(props: Partial<Parameters<typeof ActivityFormModal>[0]> = {}) {
  const user = userEvent.setup();
  const onSaved = vi.fn();
  const onClose = vi.fn();
  render(<ActivityFormModal activity={job} onClose={onClose} onSaved={onSaved} {...props} />);
  await waitFor(() => expect(saveButton()).toBeEnabled());
  return { user, onSaved, onClose };
}

describe("Edit Job — Assigned employees", () => {
  it("lists active employees alphabetically with existing assignments checked", async () => {
    await open();
    expect(shown()).toEqual(["Ana Brightwater", "Lia Stonefield", "Max Fernhollow", "Zoe Quill"]);
    expect(box(/Ana Brightwater/)).toBeChecked();
    expect(box(/Zoe Quill/)).toBeChecked();
    expect(box(/Max Fernhollow/)).not.toBeChecked();
    // 3 assigned, one of them inactive (hidden but kept).
    expect(countText()).toContain("3 employees selected");
    expect(countText()).toContain("1 inactive employee kept");
  });

  it("adding and removing sends the complete list (hidden inactive kept) with the loaded version", async () => {
    const { user, onSaved } = await open();
    await user.click(box(/Max Fernhollow/));
    await user.click(box(/Zoe Quill/));
    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const body = lastBody();
    expect([...body.employeeIds].sort()).toEqual(["e-ana", "e-max", "e-old"]);
    expect(body.assignmentsVersion).toBe("v1");
    expect(body.name).toBe("Leaf Picking");
  });

  it("doesn't send employees at all when the assignments weren't changed", async () => {
    const { user, onSaved } = await open();
    await user.click(box(/Max Fernhollow/));
    await user.click(box(/Max Fernhollow/));
    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(lastBody()).not.toHaveProperty("employeeIds");
    expect(lastBody()).not.toHaveProperty("assignmentsVersion");
  });

  it("search keeps selections outside the results; Select/Clear all visible affect only the results", async () => {
    const { user, onSaved } = await open();
    const search = screen.getByRole("searchbox", { name: "Search employees" });
    await user.type(search, "fern");
    expect(shown()).toEqual(["Max Fernhollow"]);
    await user.click(screen.getByRole("button", { name: "Select all visible" }));
    expect(countText()).toContain("4 employees selected");
    expect(countText()).toContain("showing 1 of 6");

    await user.clear(search);
    await user.type(search, "zoe");
    await user.click(screen.getByRole("button", { name: "Clear all visible" }));
    expect(countText()).toContain("3 employees selected");

    await user.clear(search);
    await user.type(search, "nobody-here");
    expect(screen.getByText(/No employees match “nobody-here”/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Select all visible" })).toBeDisabled();

    await user.clear(search);
    expect(box(/Ana Brightwater/)).toBeChecked();
    expect(box(/Max Fernhollow/)).toBeChecked();
    expect(box(/Zoe Quill/)).not.toBeChecked();
    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect([...lastBody().employeeIds].sort()).toEqual(["e-ana", "e-max", "e-old"]);
  });

  it("searches by employee number too", async () => {
    employees = [emp("e-1", "Kai", "Marsh", false, true, "A-1001"), emp("e-2", "Lou", "Pike", false, true, "B-2002")];
    await open();
    await userEvent.type(screen.getByRole("searchbox", { name: "Search employees" }), "2002");
    expect(shown()).toEqual(["Lou Pike"]);
  });

  it("inactive employees are labelled, shown only with Include inactive, and can be removed", async () => {
    const { user, onSaved } = await open();
    expect(within(list()).queryByText(/Otto Oldmere/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: /Include inactive employees \(2\)/ }));
    expect(shown()).toEqual(["Ana Brightwater", "Lia Stonefield", "Max Fernhollow", "Otto Oldmere", "Rita Retired", "Zoe Quill"]);
    const otto = box(/Otto Oldmere/);
    expect(otto).toBeChecked();
    expect(within(otto.closest("label")!).getByText("Inactive")).toBeInTheDocument();
    await user.click(otto);
    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect([...lastBody().employeeIds].sort()).toEqual(["e-ana", "e-zoe"]);
  });

  it("Select all visible with inactive hidden doesn't add inactive employees", async () => {
    const { user, onSaved } = await open();
    await user.click(screen.getByRole("button", { name: "Select all visible" }));
    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    // e-old (already assigned, hidden) kept; e-ret (inactive, unassigned) not added.
    expect([...lastBody().employeeIds].sort()).toEqual(["e-ana", "e-lia", "e-max", "e-old", "e-zoe"]);
  });

  it("an empty selection is sent as an empty list (nobody, never everybody)", async () => {
    const { user, onSaved } = await open();
    await user.click(screen.getByRole("checkbox", { name: /Include inactive employees/ }));
    await user.click(screen.getByRole("button", { name: "Clear all visible" }));
    expect(countText()).toContain("No employees selected");
    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(lastBody().employeeIds).toEqual([]);
  });

  it("works on the complete list, well beyond one page of results", async () => {
    employees = Array.from({ length: 650 }, (_, i) => emp(`e-${String(i).padStart(4, "0")}`, `Person${String(i).padStart(4, "0")}`, "Test", i % 50 === 0));
    const { user, onSaved } = await open();
    expect(shown()).toHaveLength(650);
    expect(countText()).toContain("13 employees selected");
    await user.click(screen.getByRole("button", { name: "Select all visible" }));
    expect(countText()).toContain("650 employees selected");
    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(lastBody().employeeIds).toHaveLength(650);
  });

  it("Cancel saves nothing", async () => {
    const { user, onClose } = await open();
    await user.click(box(/Max Fernhollow/));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalled();
    expect(patches()).toHaveLength(0);
  });

  it("a failed load keeps Save disabled (never treated as nobody assigned) until a retry succeeds", async () => {
    loadResult = "fail";
    const user = userEvent.setup();
    render(<ActivityFormModal activity={job} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText(/Could not load employees/)).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    await user.click(saveButton());
    expect(patches()).toHaveLength(0);

    loadResult = "ok";
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(saveButton()).toBeEnabled());
    expect(box(/Ana Brightwater/)).toBeChecked();
  });

  it("a malformed load response is a failure too, not an empty list", async () => {
    loadResult = "bad";
    render(<ActivityFormModal activity={job} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText(/Could not load employees/)).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it("Save is disabled while the employee list is loading", () => {
    apiMock.mockImplementation(() => new Promise(() => {}));
    render(<ActivityFormModal activity={job} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(saveButton()).toBeDisabled();
    expect(screen.getAllByText("Loading employees...").length).toBeGreaterThan(0);
  });

  it("a conflict is shown, nothing is closed, and Reload employees refreshes the list and version", async () => {
    const { user, onSaved } = await open();
    saveResult = {
      status: 409,
      message: "Employees for this Job were changed by someone else while this form was open. Nothing was saved.",
      code: "activity_assignments_changed",
    };
    await user.click(box(/Lia Stonefield/));
    await user.click(saveButton());
    expect(await screen.findByText(/changed by someone else/)).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();

    employees = employees.map((e) => (e.id === "e-max" ? { ...e, assigned: true } : e));
    version = "v2";
    saveResult = null;
    await user.click(screen.getByRole("button", { name: "Reload employees" }));
    await waitFor(() => expect(box(/Max Fernhollow/)).toBeChecked());
    expect(box(/Lia Stonefield/)).not.toBeChecked();
    await user.click(box(/Lia Stonefield/));
    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(lastBody().assignmentsVersion).toBe("v2");
    expect([...lastBody().employeeIds].sort()).toEqual(["e-ana", "e-lia", "e-max", "e-old", "e-zoe"]);
  });

  it("shows the server's employee error on the section", async () => {
    const { user } = await open();
    saveResult = { status: 400, message: "Validation failed", errors: { employeeIds: "An inactive Job can't be assigned to employees." } };
    await user.click(box(/Lia Stonefield/));
    await user.click(saveButton());
    expect(await screen.findByText("An inactive Job can't be assigned to employees.")).toBeInTheDocument();
  });

  it("Add Job has no employee list (assign after saving) and never loads one", () => {
    render(<ActivityFormModal activity={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByRole("group", { name: "Employees" })).not.toBeInTheDocument();
    expect(screen.getByText(/assign employees to this Job after it is saved/)).toBeInTheDocument();
    expect(saveButton()).toBeEnabled();
    expect(apiMock).not.toHaveBeenCalled();
  });
});

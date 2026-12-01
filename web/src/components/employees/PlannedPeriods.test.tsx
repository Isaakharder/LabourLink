// @vitest-environment jsdom
//
// Planned periods in the Add/Edit Employee form, the Employment Timeline
// editor and the timeline graph: add/edit/remove the right row, the request
// carries the complete list and its version only when plans changed, field
// errors and overlap warnings, read-only viewers, and the planned bars
// (dashed, labelled Planned, sub-lanes for overlaps, opening the right plan).
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EmployeeFormModal } from "./EmployeeFormModal";
import { EmploymentDatesModal } from "./EmploymentDatesModal";
import { EmploymentTimelineGraph } from "./EmploymentTimelineGraph";
import { Employee } from "../../lib/employeeTypes";
import { EmploymentTimelineEmployee } from "../../lib/employmentPeriodTypes";
import { PLANNED_PERIODS_NOTE } from "../../lib/plannedPeriods";

const sent: { method: string; path: string; body: Record<string, unknown> }[] = [];
let nextSaveError: { status: number; message: string; errors?: Record<string, string> } | null = null;

vi.mock("../../lib/api", () => {
  class ApiError extends Error {
    status: number;
    errors?: Record<string, string>;
    constructor(status: number, message: string, errors?: Record<string, string>) {
      super(message);
      this.status = status;
      this.errors = errors;
    }
  }
  return {
    ApiError,
    api: vi.fn((path: string, options?: RequestInit) => {
      if (path.startsWith("/api/activities")) return Promise.resolve({ activities: [] });
      if (path.startsWith("/api/break-profiles")) return Promise.resolve({ breakProfiles: [] });
      if (path === "/api/employee-groups") return Promise.resolve({ groups: [], ungrouped: { employeeCount: 0, activeEmployeeCount: 0 } });
      if (path.startsWith("/api/employees") && (options?.method === "PATCH" || options?.method === "POST")) {
        sent.push({ method: options.method, path, body: JSON.parse(options.body as string) });
        if (nextSaveError) {
          const e = nextSaveError;
          nextSaveError = null;
          return Promise.reject(new ApiError(e.status, e.message, e.errors));
        }
        return Promise.resolve({ employee: { id: "emp-1", assignedActivities: [], firstName: "A", lastName: "B", device: null } });
      }
      return Promise.reject(new Error(`Unhandled mock api() call in test: ${path}`));
    }),
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  sent.length = 0;
  nextSaveError = null;
});

const PLANS = [
  { id: "p1", startDate: "2027-04-05", endDate: "2027-11-26" },
  { id: "p2", startDate: "2027-06-01", endDate: "2027-09-30" },
];

function existing(overrides: Partial<Employee> = {}): Employee {
  return {
    id: "emp-1",
    firstName: "Antonio",
    lastName: "Miss",
    gender: null,
    dateOfBirth: null,
    email: null,
    phoneNumber: null,
    jobGroup: null,
    startDate: "2026-04-06",
    isActive: true,
    employeeNumber: null,
    nationality: "Mexican",
    preferredLanguage: null,
    photoUrl: null,
    securityRoleId: 1,
    securityRole: "Employee",
    teamRoleId: 1,
    teamRole: "Team Member",
    device: null,
    assignedActivities: [],
    breakProfileId: null,
    breakProfile: null,
    employeeGroup: null,
    workPermitExpiryDate: "2026-11-28",
    workPermitNotifyLeadMonths: 6,
    workPermitNotifyLeadDays: null,
    employmentEndDate: null,
    vacationStartDate: null,
    vacationEndDate: null,
    createdAt: "",
    updatedAt: "",
    plannedPeriods: PLANS,
    plannedPeriodsVersion: "ver-1",
    ...overrides,
  } as Employee;
}

function timelineEmployee(overrides: Partial<EmploymentTimelineEmployee> = {}): EmploymentTimelineEmployee {
  return {
    id: "emp-1",
    firstName: "Antonio",
    lastName: "Miss",
    nationality: "Mexican",
    jobGroup: null,
    employeeGroup: null,
    isActive: true,
    employmentStartDate: "2026-04-06",
    workPermitExpiryDate: "2026-11-28",
    endDifferentDate: null,
    vacationStartDate: "2026-07-06",
    vacationEndDate: "2026-07-17",
    workPermit: null,
    employmentType: null,
    workGroup: null,
    hasUsableDates: true,
    timelineEndDate: "2026-11-28",
    timelineEndSource: "workPermitExpiry",
    timelineLabel: "employed",
    statuses: ["current", "planned"],
    plannedOnly: false,
    plannedPeriods: PLANS,
    plannedPeriodsVersion: "ver-1",
    ...overrides,
  };
}

const rows = () => screen.getAllByRole("group", { name: /^Planned period \d+$/ });
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));

describe("Employee form: Next employment / permit periods", () => {
  it("shows the section below the confirmed dates, with the planning-only note", () => {
    render(<EmployeeFormModal employee={existing()} onClose={vi.fn()} onSaved={vi.fn()} />);
    const section = screen.getByRole("group", { name: "Next employment / permit periods" });
    expect(within(section).getByText(PLANNED_PERIODS_NOTE)).toBeInTheDocument();
    expect(rows()).toHaveLength(2);
    expect(within(rows()[0]).getByLabelText(/^Planned Start Date/)).toHaveValue("2027-04-05");
    // The confirmed fields are still there, unchanged.
    expect(screen.getByLabelText(/Employment Start Date/)).toHaveValue("2026-04-06");
    expect(screen.getByLabelText(/Work Permit Expiry Date/)).toHaveValue("2026-11-28");
    // Overlapping plans are flagged on both rows.
    expect(within(rows()[0]).getByText(/Overlaps planned period 2/)).toBeInTheDocument();
    expect(within(rows()[1]).getByText(/Overlaps planned period 1/)).toBeInTheDocument();
  });

  it("doesn't send plans when they weren't touched", async () => {
    const onSaved = vi.fn();
    render(<EmployeeFormModal employee={existing()} onClose={vi.fn()} onSaved={onSaved} />);
    save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(sent[0].body).not.toHaveProperty("plannedPeriods");
    expect(sent[0].body).not.toHaveProperty("plannedPeriodsVersion");
  });

  it("removes the chosen plan and adds another, sending the full list with its version", async () => {
    const onSaved = vi.fn();
    render(<EmployeeFormModal employee={existing()} onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove planned period 1" }));
    expect(rows()).toHaveLength(1);
    expect(within(rows()[0]).getByLabelText(/^Planned Start Date/)).toHaveValue("2027-06-01");
    fireEvent.click(screen.getByRole("button", { name: /Add another planned period/ }));
    fireEvent.change(within(rows()[1]).getByLabelText(/^Planned Start Date/), { target: { value: "2028-04-03" } });
    fireEvent.change(within(rows()[1]).getByLabelText(/^Planned End Date/), { target: { value: "2028-11-24" } });
    save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(sent[0].body.plannedPeriods).toEqual([
      { id: "p2", startDate: "2027-06-01", endDate: "2027-09-30" },
      { startDate: "2028-04-03", endDate: "2028-11-24" },
    ]);
    expect(sent[0].body.plannedPeriodsVersion).toBe("ver-1");
    // Confirmed dates sent unchanged.
    expect(sent[0].body.startDate).toBe("2026-04-06");
    expect(sent[0].body.workPermitExpiryDate).toBe("2026-11-28");
    expect(sent[0].body.employmentEndDate).toBeNull();
  });

  it("blocks saving an incomplete, reversed or duplicate plan, with the message beside it", () => {
    render(<EmployeeFormModal employee={existing({ plannedPeriods: [] })} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Add another planned period/ }));
    save();
    expect(within(rows()[0]).getByText("Enter the Planned Start Date")).toBeInTheDocument();
    fireEvent.change(within(rows()[0]).getByLabelText(/^Planned Start Date/), { target: { value: "2027-05-02" } });
    fireEvent.change(within(rows()[0]).getByLabelText(/^Planned End Date/), { target: { value: "2027-05-01" } });
    save();
    expect(within(rows()[0]).getByText(/can't be before the Planned Start Date/)).toBeInTheDocument();
    fireEvent.change(within(rows()[0]).getByLabelText(/^Planned End Date/), { target: { value: "2027-10-29" } });
    fireEvent.click(screen.getByRole("button", { name: /Add another planned period/ }));
    fireEvent.change(within(rows()[1]).getByLabelText(/^Planned Start Date/), { target: { value: "2027-05-02" } });
    fireEvent.change(within(rows()[1]).getByLabelText(/^Planned End Date/), { target: { value: "2027-10-29" } });
    save();
    expect(within(rows()[1]).getByText(/Same dates as planned period 1/)).toBeInTheDocument();
    expect(sent).toHaveLength(0);
  });

  it("says when a plan overlaps the current employment (allowed)", () => {
    render(<EmployeeFormModal employee={existing({ plannedPeriods: [{ id: "r", startDate: "2026-11-15", endDate: "2027-11-30" }] })} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(within(rows()[0]).getByText(/Overlaps the current employment dates/)).toBeInTheDocument();
  });

  it("Add Employee sends plans without a version", async () => {
    const onSaved = vi.fn();
    render(<EmployeeFormModal employee={null} onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.change(screen.getByLabelText(/First name/), { target: { value: "Cara" } });
    fireEvent.change(screen.getByLabelText(/Last name/), { target: { value: "Lopez" } });
    fireEvent.change(screen.getByLabelText(/Nationality/), { target: { value: "Guatemalan" } });
    fireEvent.change(screen.getByLabelText(/Employment Start Date/), { target: { value: "2026-05-04" } });
    fireEvent.click(screen.getByRole("button", { name: /Add another planned period/ }));
    fireEvent.change(within(rows()[0]).getByLabelText(/^Planned Start Date/), { target: { value: "2027-05-03" } });
    fireEvent.change(within(rows()[0]).getByLabelText(/^Planned End Date/), { target: { value: "2027-10-29" } });
    save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(sent[0].method).toBe("POST");
    expect(sent[0].body.plannedPeriods).toEqual([{ startDate: "2027-05-03", endDate: "2027-10-29" }]);
    expect(sent[0].body).not.toHaveProperty("plannedPeriodsVersion");
  });

  it("shows the stale-edit refusal and stays open", async () => {
    nextSaveError = { status: 409, message: "Someone else changed this employee's planned periods after you opened them. Nothing was saved." };
    const onSaved = vi.fn();
    render(<EmployeeFormModal employee={existing()} onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove planned period 2" }));
    save();
    expect(await screen.findByText(/Someone else changed this employee's planned periods/)).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("shows a server field error beside the right row", async () => {
    nextSaveError = { status: 400, message: "", errors: { "plannedPeriods.1.endDate": "Planned End Date must be a real date (YYYY-MM-DD)" } };
    render(<EmployeeFormModal employee={existing()} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(within(rows()[1]).getByLabelText(/^Planned End Date/), { target: { value: "2027-10-01" } });
    save();
    await waitFor(() => expect(within(rows()[1]).getByText(/must be a real date/)).toBeInTheDocument());
  });
});

describe("Employment Timeline editor", () => {
  it("opens on the clicked plan, edits it, and sends the same records", async () => {
    const onSaved = vi.fn();
    render(<EmploymentDatesModal employee={timelineEmployee()} readOnly={false} focusPlannedPeriodId="p2" onClose={vi.fn()} onSaved={onSaved} />);
    const focused = document.querySelector(".planned-period-row-focused") as HTMLElement;
    expect(focused).toHaveAttribute("data-planned-period-id", "p2");
    expect(within(focused).getByLabelText(/^Planned Start Date/)).toHaveFocus();
    fireEvent.change(within(focused).getByLabelText(/^Planned End Date/), { target: { value: "2027-10-15" } });
    save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(sent[0].path).toBe("/api/employees/emp-1");
    expect(sent[0].body.plannedPeriods).toEqual([PLANS[0], { ...PLANS[1], endDate: "2027-10-15" }]);
    expect(sent[0].body.plannedPeriodsVersion).toBe("ver-1");
    expect(sent[0].body.vacationStartDate).toBe("2026-07-06");
  });

  it("is read-only for a Manager", () => {
    render(<EmploymentDatesModal employee={timelineEmployee()} readOnly focusPlannedPeriodId="p1" onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /Remove planned period/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Add another planned period/ })).not.toBeInTheDocument();
    for (const input of screen.getAllByLabelText(/Planned (Start|End) Date/)) expect(input).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
  });
});

describe("Timeline graph: planned bars", () => {
  const renderGraph = (employees: EmploymentTimelineEmployee[], onEditPlannedPeriod = vi.fn(), onEditDates = vi.fn()) =>
    render(
      <EmploymentTimelineGraph
        employees={employees}
        range={{ start: "2026-04-01", end: "2028-12-31" }}
        today="2026-12-01"
        canEdit
        scrollToTodayToken={0}
        onEditDates={onEditDates}
        onEditPlannedPeriod={onEditPlannedPeriod}
      />
    );

  it("draws each plan dashed and labelled Planned on the employee's row, and opens that plan", () => {
    const onEditPlannedPeriod = vi.fn();
    renderGraph([timelineEmployee({ plannedPeriods: [PLANS[0], { id: "p3", startDate: "2028-04-03", endDate: "2028-11-24" }] })], onEditPlannedPeriod);
    const bars = document.querySelectorAll(".employment-timeline-track .employment-timeline-bar-planned");
    expect(bars).toHaveLength(2);
    expect(bars[0]).toHaveTextContent("Planned");
    expect(bars[0].getAttribute("title")).toMatch(/Planned Start Date: 2027-04-05\nPlanned End Date: 2027-11-26/);
    fireEvent.click(screen.getByRole("button", { name: "1. Antonio Miss: edit planned period 2028-04-03 to 2028-11-24" }));
    expect(onEditPlannedPeriod).toHaveBeenCalledWith(expect.objectContaining({ id: "emp-1" }), "p3");
    // No overlap: one lane, normal row height; confirmed bar and vacation unchanged.
    const track = document.querySelector(".employment-timeline-track") as HTMLElement;
    expect(track).toHaveAttribute("data-lanes", "1");
    expect(track.style.height).toBe("");
    expect(document.querySelector(".employment-timeline-track .employment-timeline-bar-current")).toBeInTheDocument();
    expect(document.querySelector(".employment-timeline-track .employment-timeline-vacation")).toBeInTheDocument();
  });

  it("gives overlapping periods sub-lanes, with the name column growing to match", () => {
    renderGraph([timelineEmployee({ plannedPeriods: [{ id: "r", startDate: "2026-11-15", endDate: "2027-11-30" }, ...PLANS] })]);
    const track = document.querySelector(".employment-timeline-track") as HTMLElement;
    expect(track).toHaveAttribute("data-lanes", "3");
    const rowhead = document.querySelector(".employment-timeline-rowhead") as HTMLElement;
    expect(rowhead.style.height).toBe(track.style.height);
    expect(track.style.height).not.toBe("");
    const lanes = [...document.querySelectorAll(".employment-timeline-track .employment-timeline-bar-planned")].map((b) => b.getAttribute("data-lane"));
    expect(new Set(lanes).size).toBeGreaterThan(1);
    // Every bar is still a clickable button.
    expect(screen.getAllByRole("button", { name: /planned period/ })).toHaveLength(3);
  });

  it("an inactive employee shown for a plan has only planned bars and an Inactive tag", () => {
    renderGraph([timelineEmployee({ isActive: false, plannedOnly: true, hasUsableDates: false, timelineLabel: null, timelineEndDate: null, plannedPeriods: [PLANS[0]] })]);
    expect(document.querySelector(".employment-timeline-bar-missing-dates")).not.toBeInTheDocument();
    expect(document.querySelector(".employment-timeline-track .employment-timeline-bar-current")).not.toBeInTheDocument();
    expect(document.querySelectorAll(".employment-timeline-track .employment-timeline-bar-planned")).toHaveLength(1);
    expect(screen.getByText("Inactive")).toBeInTheDocument();
  });

  it("numbers each employee once however many plans they have, and lists Planned in the legend", () => {
    renderGraph([timelineEmployee({ plannedPeriods: [...PLANS, { id: "p3", startDate: "2028-04-03", endDate: "2028-11-24" }] }), timelineEmployee({ id: "e2", firstName: "Ben", plannedPeriods: [] })]);
    expect([...document.querySelectorAll(".employment-timeline-rowhead .employment-timeline-rowhead-number")].map((n) => n.textContent)).toEqual(["1", "2"]);
    expect(screen.getByText("Planned (planning only, not confirmed)")).toBeInTheDocument();
  });
});

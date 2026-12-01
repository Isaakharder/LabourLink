// Planned periods: form rules, and how the timeline lays them out, sizes its
// range, numbers its rows and exports them.
import { describe, expect, it } from "vitest";
import { draftOverlaps, draftsChanged, draftsToPayload, plannedPeriodErrors, toDrafts } from "./plannedPeriods";
import {
  buildEmploymentTimelineRows,
  computeFittedRange,
  computePlannedPosition,
  computeRowLayout,
  EMPLOYMENT_TIMELINE_COLUMNS,
  employmentTimelineRowCells,
  filterEmploymentTimelineEmployees,
} from "./employmentTimeline";
import { EMPTY_FILTER_STATE, EmploymentTimelineEmployee } from "./employmentPeriodTypes";

function emp(overrides: Partial<EmploymentTimelineEmployee> = {}): EmploymentTimelineEmployee {
  return {
    id: "e1",
    firstName: "Ana",
    lastName: "Reyes",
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
    plannedPeriods: [],
    plannedPeriodsVersion: "v",
    ...overrides,
  };
}

const plan = (id: string, startDate: string, endDate: string) => ({ id, startDate, endDate });

describe("plannedPeriodErrors", () => {
  const d = (startDate: string, endDate: string) => ({ key: `${startDate}${endDate}`, id: null, startDate, endDate });
  it("needs both dates", () => {
    expect(plannedPeriodErrors([d("", "2027-11-30")])).toEqual({ "plannedPeriods.0.startDate": "Enter the Planned Start Date" });
    expect(plannedPeriodErrors([d("2027-04-05", "")])).toEqual({ "plannedPeriods.0.endDate": "Enter the Planned End Date" });
  });
  it("refuses impossible dates, accepts a leap day", () => {
    expect(plannedPeriodErrors([d("2027-02-29", "2027-03-01")])["plannedPeriods.0.startDate"]).toMatch(/real date/);
    expect(plannedPeriodErrors([d("2028-02-29", "2028-03-01")])).toEqual({});
  });
  it("refuses an end before the start, allows one day", () => {
    expect(plannedPeriodErrors([d("2027-05-02", "2027-05-01")])["plannedPeriods.0.endDate"]).toMatch(/can't be before/);
    expect(plannedPeriodErrors([d("2027-05-01", "2027-05-01")])).toEqual({});
  });
  it("refuses duplicates but allows overlaps", () => {
    expect(plannedPeriodErrors([d("2027-04-05", "2027-11-30"), d("2027-04-05", "2027-11-30")])).toEqual({
      "plannedPeriods.1.startDate": "Same dates as planned period 1: remove one of them",
    });
    expect(plannedPeriodErrors([d("2027-04-05", "2027-11-30"), d("2027-06-01", "2027-12-31")])).toEqual({});
  });
});

describe("draft helpers", () => {
  const loaded = [plan("a", "2027-04-05", "2027-11-30"), plan("b", "2028-04-03", "2028-11-30")];
  it("detects edits, removals and additions only", () => {
    const drafts = toDrafts(loaded);
    expect(draftsChanged(drafts, loaded)).toBe(false);
    expect(draftsChanged([drafts[0]], loaded)).toBe(true);
    expect(draftsChanged([drafts[0], { ...drafts[1], endDate: "2028-12-01" }], loaded)).toBe(true);
    expect(draftsChanged([...drafts, { key: "n", id: null, startDate: "", endDate: "" }], loaded)).toBe(true);
  });
  it("sends ids for existing rows only", () => {
    expect(draftsToPayload([...toDrafts(loaded.slice(0, 1)), { key: "n", id: null, startDate: "2029-04-02", endDate: "2029-11-30" }])).toEqual([
      { id: "a", startDate: "2027-04-05", endDate: "2027-11-30" },
      { startDate: "2029-04-02", endDate: "2029-11-30" },
    ]);
  });
  it("numbers overlaps per row and ignores incomplete rows", () => {
    expect(draftOverlaps([plan("a", "2027-01-01", "2027-03-01"), plan("b", "2027-03-01", "2027-04-01"), { startDate: "2027-02-01", endDate: "" }])).toEqual([[2], [1], []]);
  });
});

describe("timeline layout", () => {
  it("keeps non-overlapping plans in the confirmed bar's lane (gaps visible)", () => {
    const l = computeRowLayout(emp({ plannedPeriods: [plan("p1", "2027-04-05", "2027-11-26"), plan("p2", "2028-04-03", "2028-11-24")] }));
    expect(l.laneCount).toBe(1);
    expect(l.confirmedLane).toBe(0);
    expect(l.plans.map((p) => p.lane)).toEqual([0, 0]);
  });
  it("puts a renewal overlapping the confirmed period in its own sub-lane", () => {
    const l = computeRowLayout(emp({ plannedPeriods: [plan("r", "2026-11-15", "2027-11-30")] }));
    expect(l.laneCount).toBe(2);
    expect(l.plans[0].lane).toBe(1);
  });
  it("packs overlapping plans into as few lanes as possible", () => {
    const l = computeRowLayout(
      emp({
        plannedPeriods: [plan("a", "2027-01-04", "2027-06-30"), plan("b", "2027-03-01", "2027-09-30"), plan("c", "2027-07-05", "2027-12-17")],
      })
    );
    // a fits beside the confirmed bar; b overlaps a; c fits after a.
    expect(Object.fromEntries(l.plans.map((p) => [p.plan.id, p.lane]))).toEqual({ a: 0, b: 1, c: 0 });
    expect(l.laneCount).toBe(2);
  });
  it("an ongoing confirmed bar pushes every later plan to a sub-lane", () => {
    const l = computeRowLayout(emp({ timelineEndDate: null, timelineLabel: "ongoing", plannedPeriods: [plan("a", "2030-01-01", "2030-02-01")] }));
    expect(l.plans[0].lane).toBe(1);
  });
  it("planned-only (inactive) rows have no confirmed lane", () => {
    const l = computeRowLayout(emp({ plannedOnly: true, isActive: false, hasUsableDates: false, plannedPeriods: [plan("a", "2027-04-05", "2027-11-26")] }));
    expect(l.confirmedLane).toBeNull();
    expect(l.laneCount).toBe(1);
    expect(l.plans[0].lane).toBe(0);
  });
  it("draws a plan in whole day slots, across month and year boundaries", () => {
    const range = { start: "2027-12-01", end: "2028-03-31" }; // 122 days, Feb 2028 has 29
    const p = computePlannedPosition(plan("a", "2028-01-01", "2028-02-29"), range);
    expect(p.leftPercent).toBeCloseTo((31 / 122) * 100);
    expect(p.leftPercent + p.widthPercent).toBeCloseTo(((31 + 31 + 29) / 122) * 100); // ends on 1 March's gridline
    expect(p.inRange).toBe(true);
    expect(computePlannedPosition(plan("b", "2027-01-01", "2027-11-30"), range).inRange).toBe(false);
    expect(computePlannedPosition(plan("c", "2027-11-01", "2027-12-10"), range).clippedStart).toBe(true);
  });
});

describe("timeline range, rows and exports", () => {
  it("Full timeline includes every planned period", () => {
    const r = computeFittedRange(
      [emp({ plannedPeriods: [plan("a", "2028-04-03", "2028-11-24")] }), emp({ id: "e2", plannedOnly: true, hasUsableDates: false, plannedPeriods: [plan("b", "2025-12-01", "2026-01-31")] })],
      "2026-12-01"
    );
    expect(r).toEqual({ start: "2025-12-01", end: "2028-11-24" });
  });
  it("a planned-only employee alone still gives a range", () => {
    expect(computeFittedRange([emp({ plannedOnly: true, hasUsableDates: false, plannedPeriods: [plan("a", "2027-04-05", "2027-11-26")] })], "2026-12-01")).toEqual({
      start: "2027-04-05",
      end: "2027-11-26",
    });
  });
  it("one row per employee, every plan in its own column, confirmed and vacation dates kept", () => {
    const rows = buildEmploymentTimelineRows([
      emp({ plannedPeriods: [plan("a", "2027-04-05", "2027-11-26"), plan("b", "2027-06-01", "2027-09-30"), plan("c", "2028-04-03", "2028-11-24")] }),
      emp({ id: "e2", firstName: "Ben", plannedOnly: true, isActive: false, hasUsableDates: false, timelineLabel: null, plannedPeriods: [plan("d", "2027-05-03", "2027-10-29")] }),
      emp({ id: "e3", firstName: "Cara", plannedPeriods: [] }),
    ]);
    expect(rows.map((r) => r.number)).toEqual([1, 2, 3]);
    const cells = employmentTimelineRowCells(rows[0]);
    expect(cells).toHaveLength(EMPLOYMENT_TIMELINE_COLUMNS.length);
    expect(EMPLOYMENT_TIMELINE_COLUMNS[EMPLOYMENT_TIMELINE_COLUMNS.length - 1]).toBe("Planned periods (planning only)");
    expect(cells[cells.length - 1]).toBe("Planned 2027-04-05 to 2027-11-26; Planned 2027-06-01 to 2027-09-30; Planned 2028-04-03 to 2028-11-24");
    expect(rows[0].startDate).toBe("2026-04-06");
    expect(rows[0].workPermitExpiryDate).toBe("2026-11-28");
    expect(rows[0].vacationStartDate).toBe("2026-07-06");
    expect(rows[1].status).toBe("Inactive (shown for planned periods)");
    expect(rows[2].plannedPeriods).toBe("");
  });
  it("filters count each employee once", () => {
    const list = [
      emp({ plannedPeriods: [plan("a", "2027-04-05", "2027-11-26"), plan("b", "2028-04-03", "2028-11-24")] }),
      emp({ id: "e2", statuses: ["current"] }),
    ];
    expect(filterEmploymentTimelineEmployees(list, { ...EMPTY_FILTER_STATE, statuses: ["planned"] }).map((e) => e.id)).toEqual(["e1"]);
    expect(filterEmploymentTimelineEmployees(list, EMPTY_FILTER_STATE)).toHaveLength(2);
  });
});

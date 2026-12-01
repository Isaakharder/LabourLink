// Selected-date staffing preview: who counts on a day, and the date/pixel
// helpers the orange marker uses.
import { describe, expect, it } from "vitest";
import {
  computeStaffingOnDate,
  confirmedCoversDate,
  dateAtTrackPx,
  filterEmploymentTimelineEmployees,
  formatLongDate,
  formatShortDate,
  plannedCoversDate,
  rangeDayCount,
  rangeIncluding,
  selectedDatePercent,
} from "./employmentTimeline";
import { EMPTY_FILTER_STATE, EmploymentTimelineEmployee } from "./employmentPeriodTypes";

let n = 0;
function emp(overrides: Partial<EmploymentTimelineEmployee> = {}): EmploymentTimelineEmployee {
  n += 1;
  return {
    id: `e${n}`,
    firstName: "Test",
    lastName: `Person ${n}`,
    nationality: "Mexican",
    jobGroup: null,
    employeeGroup: null,
    isActive: true,
    employmentStartDate: "2027-04-05",
    workPermitExpiryDate: "2027-11-26",
    endDifferentDate: null,
    vacationStartDate: null,
    vacationEndDate: null,
    workPermit: null,
    employmentType: null,
    workGroup: null,
    hasUsableDates: true,
    timelineEndDate: "2027-11-26",
    timelineEndSource: "workPermitExpiry",
    timelineLabel: "employed",
    statuses: ["current"],
    plannedOnly: false,
    plannedPeriods: [],
    ...overrides,
  };
}
const plan = (startDate: string, endDate: string) => ({ id: `p-${startDate}-${endDate}`, startDate, endDate });
const count = (list: EmploymentTimelineEmployee[], date: string) => computeStaffingOnDate(list, date);

describe("confirmed coverage", () => {
  const e = emp();
  it("includes the start and end days, nothing outside", () => {
    expect(confirmedCoversDate(e, "2027-04-04")).toBe(false);
    expect(confirmedCoversDate(e, "2027-04-05")).toBe(true);
    expect(confirmedCoversDate(e, "2027-11-26")).toBe(true);
    expect(confirmedCoversDate(e, "2027-11-27")).toBe(false);
  });
  it("ends on End Different Date when entered (server's timelineEndDate)", () => {
    const ended = emp({ endDifferentDate: "2027-08-13", timelineEndDate: "2027-08-13", timelineEndSource: "endDifferentDate" });
    expect(confirmedCoversDate(ended, "2027-08-13")).toBe(true);
    expect(confirmedCoversDate(ended, "2027-08-14")).toBe(false);
  });
  it("ongoing (no end) covers every later day", () => {
    const ongoing = emp({ workPermitExpiryDate: null, timelineEndDate: null, timelineLabel: "ongoing" });
    expect(confirmedCoversDate(ongoing, "2040-01-01")).toBe(true);
    expect(confirmedCoversDate(ongoing, "2027-04-04")).toBe(false);
  });
  it("never invents a start: missing Employment Start Date covers nothing", () => {
    const missing = emp({ hasUsableDates: false, employmentStartDate: null, timelineEndDate: null, timelineLabel: null });
    expect(confirmedCoversDate(missing, "2027-06-01")).toBe(false);
    expect(count([missing], "2027-06-01").employees).toBe(0);
  });
  it("an inactive employee shown for plans: their old confirmed dates don't count", () => {
    const returning = emp({
      isActive: false,
      plannedOnly: true,
      hasUsableDates: false,
      employmentStartDate: "2026-04-06",
      timelineEndDate: null,
      plannedPeriods: [plan("2027-04-05", "2027-11-26")],
    });
    expect(count([returning], "2026-06-01").employees).toBe(0); // old season: not drawn, not counted
    expect(count([returning], "2027-06-01").employees).toBe(1); // their plan counts
  });
});

describe("unique counts", () => {
  it("counts a person once across overlapping confirmed and planned periods", () => {
    const e = emp({ plannedPeriods: [plan("2027-11-01", "2028-11-24"), plan("2027-10-01", "2027-12-31")] });
    expect(count([e], "2027-11-15")).toEqual({ employees: 1, onVacation: 0, available: 1 });
  });
  it("planned-only coverage counts (planning only), gaps don't", () => {
    const e = emp({ plannedPeriods: [plan("2028-04-03", "2028-11-24")] });
    expect(plannedCoversDate(e, "2028-04-03")).toBe(true);
    expect(count([e], "2028-01-15").employees).toBe(0); // gap between confirmed and plan
    expect(count([e], "2028-04-03").employees).toBe(1);
    expect(count([e], "2028-11-24").employees).toBe(1);
    expect(count([e], "2028-11-25").employees).toBe(0);
  });
  it("adds up several people", () => {
    const list = [emp(), emp({ employmentStartDate: "2027-06-01" }), emp({ hasUsableDates: false, employmentStartDate: null, timelineEndDate: null, plannedPeriods: [plan("2027-05-01", "2027-05-31")] })];
    expect(count(list, "2027-05-15").employees).toBe(2);
    expect(count(list, "2027-06-01").employees).toBe(2);
  });
});

describe("vacation", () => {
  const onLeave = emp({ vacationStartDate: "2027-07-05", vacationEndDate: "2027-07-16" });
  it("counts only covered employees whose vacation includes the day, inclusively", () => {
    expect(count([onLeave, emp()], "2027-07-04")).toEqual({ employees: 2, onVacation: 0, available: 2 });
    expect(count([onLeave, emp()], "2027-07-05")).toEqual({ employees: 2, onVacation: 1, available: 1 });
    expect(count([onLeave, emp()], "2027-07-16")).toEqual({ employees: 2, onVacation: 1, available: 1 });
    expect(count([onLeave, emp()], "2027-07-17")).toEqual({ employees: 2, onVacation: 0, available: 2 });
  });
  it("a vacation day outside any coverage isn't counted", () => {
    const e = emp({ vacationStartDate: "2027-11-20", vacationEndDate: "2027-12-05" });
    expect(count([e], "2027-12-01")).toEqual({ employees: 0, onVacation: 0, available: 0 });
  });
});

describe("filters", () => {
  it("only employees the filters include", () => {
    const list = [emp({ nationality: "Mexican" }), emp({ nationality: "Jamaican" }), emp({ nationality: "Jamaican", vacationStartDate: "2027-06-01", vacationEndDate: "2027-06-30" })];
    const filtered = filterEmploymentTimelineEmployees(list, { ...EMPTY_FILTER_STATE, nationalities: ["Jamaican"] });
    expect(count(filtered, "2027-06-15")).toEqual({ employees: 2, onVacation: 1, available: 1 });
    expect(count(list, "2027-06-15")).toEqual({ employees: 3, onVacation: 1, available: 2 });
  });
});

describe("calendar edges (date strings only, Toronto days)", () => {
  it("leap day and year/month boundaries", () => {
    const e = emp({ employmentStartDate: "2028-02-29", workPermitExpiryDate: "2028-12-31", timelineEndDate: "2028-12-31" });
    expect(count([e], "2028-02-28").employees).toBe(0);
    expect(count([e], "2028-02-29").employees).toBe(1);
    expect(count([e], "2028-12-31").employees).toBe(1);
    expect(count([e], "2029-01-01").employees).toBe(0);
  });
  it("DST change days are ordinary whole days", () => {
    // 2027-03-14 (spring forward) and 2027-11-07 (fall back) in Toronto.
    const e = emp({ employmentStartDate: "2027-03-14", workPermitExpiryDate: "2027-11-07", timelineEndDate: "2027-11-07" });
    expect(count([e], "2027-03-13").employees).toBe(0);
    expect(count([e], "2027-03-14").employees).toBe(1);
    expect(count([e], "2027-11-07").employees).toBe(1);
    expect(count([e], "2027-11-08").employees).toBe(0);
    const range = { start: "2027-03-01", end: "2027-03-31" };
    expect(dateAtTrackPx(range, 10, 13 * 10)).toBe("2027-03-14");
    expect(dateAtTrackPx(range, 10, 14 * 10 - 0.01)).toBe("2027-03-14");
    expect(dateAtTrackPx(range, 10, 14 * 10)).toBe("2027-03-15");
  });
  it("formats without any time zone shift", () => {
    expect(formatLongDate("2027-03-15")).toBe("March 15, 2027");
    expect(formatLongDate("2028-02-29")).toBe("February 29, 2028");
    expect(formatShortDate("2027-01-01")).toBe("Jan 1, 2027");
  });
});

describe("marker positions", () => {
  const range = { start: "2027-12-01", end: "2028-03-31" }; // 122 days
  it("snaps any x to a whole day, clamped to the range", () => {
    expect(dateAtTrackPx(range, 5, -40)).toBe("2027-12-01");
    expect(dateAtTrackPx(range, 5, 31 * 5 + 2)).toBe("2028-01-01");
    expect(dateAtTrackPx(range, 5, (31 + 31 + 28) * 5)).toBe("2028-02-29");
    expect(dateAtTrackPx(range, 5, 99999)).toBe("2028-03-31");
  });
  it("centres the line in its day, so dateAtTrackPx of that x gives it back", () => {
    const pct = selectedDatePercent("2028-02-29", range);
    const px = (pct / 100) * rangeDayCount(range) * 7;
    expect(dateAtTrackPx(range, 7, px)).toBe("2028-02-29");
  });
  it("widens a range to include a date without moving it", () => {
    expect(rangeIncluding(range, "2028-06-15")).toEqual({ start: "2027-12-01", end: "2028-06-15" });
    expect(rangeIncluding(range, "2027-01-02")).toEqual({ start: "2027-01-02", end: "2028-03-31" });
    expect(rangeIncluding(range, "2028-01-10")).toEqual(range);
  });
});

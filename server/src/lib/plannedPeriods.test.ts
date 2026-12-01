// Pure rules for planned periods (no database).
// Run with: npm run test:planned-periods-logic
import { hasCurrentOrFuturePlan, isCalendarDate, parsePlannedPeriods, plannedOverlaps, rangesOverlap } from "./plannedPeriods";
import { resolveEmployeeTimeline } from "./employmentTimelineView";

let pass = 0;
let fail = 0;
function check(condition: boolean, label: string, extra?: unknown) {
  if (condition) pass++;
  else {
    fail++;
    console.error(`FAIL: ${label}`, extra !== undefined ? JSON.stringify(extra) : "");
  }
}

// Real calendar dates only, leap years included.
check(isCalendarDate("2028-02-29"), "29 Feb 2028 (leap year) is a date");
check(!isCalendarDate("2027-02-29"), "29 Feb 2027 isn't");
check(isCalendarDate("2000-02-29") && !isCalendarDate("2100-02-29"), "century rule: 2000 leap, 2100 not");
check(!isCalendarDate("2026-04-31") && !isCalendarDate("2026-13-01") && !isCalendarDate("2026-1-05") && !isCalendarDate("2026-01-05T00:00:00Z"), "impossible and non-YYYY-MM-DD values refused");

// Parsing.
const ok = parsePlannedPeriods([
  { startDate: "2027-04-05", endDate: "2027-04-05" },
  { id: "0b7c7a8e-8a6f-4c47-9d38-1f9c3e7f2a11", startDate: "2027-12-31", endDate: "2028-01-01" },
]);
check("periods" in ok && ok.periods.length === 2 && ok.periods[0].id === null, "a one-day plan and a plan across New Year parse", ok);
const dupId = parsePlannedPeriods([
  { id: "0b7c7a8e-8a6f-4c47-9d38-1f9c3e7f2a11", startDate: "2027-01-01", endDate: "2027-01-02" },
  { id: "0b7c7a8e-8a6f-4c47-9d38-1f9c3e7f2a11", startDate: "2027-02-01", endDate: "2027-02-02" },
]);
check("errors" in dupId && Boolean(dupId.errors["plannedPeriods.1"]), "the same id twice is refused", dupId);
const sameDatesDifferentEnd = parsePlannedPeriods([
  { startDate: "2027-04-05", endDate: "2027-11-30" },
  { startDate: "2027-04-05", endDate: "2027-12-01" },
]);
check("periods" in sameDatesDifferentEnd, "same start, different end isn't a duplicate");
check("errors" in parsePlannedPeriods([null]), "a null row is refused, not a crash");
check("periods" in parsePlannedPeriods([]), "an empty list (remove all) parses");

// Overlaps (inclusive days).
check(rangesOverlap("2027-01-01", "2027-01-10", "2027-01-10", "2027-01-20"), "sharing the last day overlaps");
check(!rangesOverlap("2027-01-01", "2027-01-10", "2027-01-11", "2027-01-20"), "the next day doesn't");
check(rangesOverlap("2026-04-06", null, "2030-01-01", "2030-01-02"), "an ongoing period overlaps anything after its start");
check(
  JSON.stringify(plannedOverlaps([{ startDate: "2027-01-01", endDate: "2027-03-01" }, { startDate: "2027-02-01", endDate: "2027-02-10" }, { startDate: "2027-04-01", endDate: "2027-04-02" }])) ===
    JSON.stringify([[2], [1], []]),
  "overlap numbers per plan"
);

// "Hasn't ended": the last day is today or later (Toronto calendar date passed in).
check(hasCurrentOrFuturePlan([{ endDate: "2026-12-01" }], "2026-12-01"), "a plan ending today hasn't ended");
check(!hasCurrentOrFuturePlan([{ endDate: "2026-11-30" }], "2026-12-01"), "a plan that ended yesterday has");

// Inclusion on the timeline.
const dates = { startDate: "2025-04-07", workPermitExpiryDate: "2025-11-28", endDifferentDate: null };
const inactiveWithPlan = resolveEmployeeTimeline({ isActive: false, hasCurrentOrFuturePlan: true, ...dates }, "2026-12-01");
check(inactiveWithPlan.included && inactiveWithPlan.plannedOnly && inactiveWithPlan.bar === null, "inactive + future plan: included, plans only", inactiveWithPlan);
check(!resolveEmployeeTimeline({ isActive: false, ...dates }, "2026-12-01").included, "inactive without a plan: excluded (unchanged)");
const active = resolveEmployeeTimeline({ isActive: true, hasCurrentOrFuturePlan: true, ...dates }, "2026-12-01");
check(active.included && !active.plannedOnly && active.bar?.label === "permitExpired", "active + plan: normal confirmed bar", active);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);

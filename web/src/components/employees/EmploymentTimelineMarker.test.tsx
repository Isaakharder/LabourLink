// @vitest-environment jsdom
//
// The frozen date header and the orange "Selected date" marker on the graph:
// the header lives outside the horizontal scroller and follows its
// scrollLeft; dragging/clicking the marker lane snaps to whole days after
// horizontal scrolling and zooming; grabbing the handle doesn't jump;
// keyboard Left/Right (Shift = a week) within the range; the marker is
// read-only and bars underneath still open the right editor.
import "@testing-library/jest-dom/vitest";
import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmploymentTimelineGraph, EmploymentTimelineGraphHandle } from "./EmploymentTimelineGraph";
import { EmploymentTimelineEmployee } from "../../lib/employmentPeriodTypes";
import { addDaysStr, TimelineRange } from "../../lib/employmentTimeline";

function employee(overrides: Partial<EmploymentTimelineEmployee> = {}): EmploymentTimelineEmployee {
  return {
    id: "e1",
    firstName: "Alice",
    lastName: "Smith",
    nationality: null,
    jobGroup: null,
    employeeGroup: null,
    isActive: true,
    employmentStartDate: "2027-01-04",
    workPermitExpiryDate: "2027-06-30",
    endDifferentDate: null,
    vacationStartDate: "2027-03-01",
    vacationEndDate: "2027-03-12",
    workPermit: null,
    employmentType: null,
    workGroup: null,
    hasUsableDates: true,
    timelineEndDate: "2027-06-30",
    timelineEndSource: "workPermitExpiry",
    timelineLabel: "employed",
    statuses: ["current", "planned"],
    plannedOnly: false,
    plannedPeriods: [
      { id: "p1", startDate: "2027-06-01", endDate: "2027-11-30" },
      { id: "p2", startDate: "2027-09-01", endDate: "2027-12-31" },
    ],
    ...overrides,
  };
}

const RANGE: TimelineRange = { start: "2027-01-01", end: "2027-12-31" }; // 365 days
const VIEWPORT_LEFT = 300;

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, value: 1000 });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderGraph(props: Partial<Parameters<typeof EmploymentTimelineGraph>[0]> = {}) {
  const ref = createRef<EmploymentTimelineGraphHandle>();
  const onSelectedDateChange = vi.fn();
  const onEditDates = vi.fn();
  const onEditPlannedPeriod = vi.fn();
  const view = render(
    <EmploymentTimelineGraph
      ref={ref}
      employees={[employee(), employee({ id: "e2", firstName: "Bob", plannedPeriods: [] })]}
      range={RANGE}
      today="2027-05-10"
      canEdit
      scrollToTodayToken={0}
      onEditDates={onEditDates}
      onEditPlannedPeriod={onEditPlannedPeriod}
      selectedDate="2027-05-10"
      onSelectedDateChange={onSelectedDateChange}
      {...props}
    />
  );
  const viewport = document.querySelector(".employment-timeline-header-viewport") as HTMLElement;
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue({ left: VIEWPORT_LEFT, right: VIEWPORT_LEFT + 1000, top: 0, bottom: 66, width: 1000, height: 66, x: VIEWPORT_LEFT, y: 0, toJSON: () => ({}) });
  return { ...view, ref, onSelectedDateChange, onEditDates, onEditPlannedPeriod };
}

const wrap = () => document.querySelector(".employment-timeline-graph-wrap") as HTMLElement;
const lane = () => document.querySelector(".employment-timeline-marker-lane") as HTMLElement;
const pxPerDay = () => parseFloat((document.querySelector(".employment-timeline-graph") as HTMLElement).style.width) / 365;
const scrollTrack = (x: number) => {
  wrap().scrollLeft = x;
  fireEvent.scroll(wrap());
};
// The day under a track x, computed independently of the component.
const dayAt = (trackX: number) => addDaysStr(RANGE.start, Math.floor(trackX / pxPerDay()));

describe("frozen header", () => {
  it("puts the employee heading, year/month rows and marker lane in one strip outside the horizontal scroller", () => {
    renderGraph();
    const header = document.querySelector(".employment-timeline-header") as HTMLElement;
    expect(header.querySelector(".employment-timeline-rowheads-header")).toHaveTextContent("Employee");
    expect(header.querySelector(".employment-timeline-scale-years")).toBeInTheDocument();
    expect(header.querySelector(".employment-timeline-scale-months")).toBeInTheDocument();
    expect(header.querySelector(".employment-timeline-marker-lane")).toBeInTheDocument();
    expect(wrap().contains(header)).toBe(false);
    expect(wrap().querySelector(".employment-timeline-scale")).toBeNull();
    // Rows and bars stay in the scroller, names stay in their own panel.
    expect(wrap().querySelectorAll(".employment-timeline-track")).toHaveLength(2);
    expect(document.querySelectorAll(".employment-timeline-rowheads .employment-timeline-rowhead")).toHaveLength(2);
  });

  it("moves the header with the track's horizontal scroll, same width", () => {
    renderGraph();
    const inner = document.querySelector(".employment-timeline-header-inner") as HTMLElement;
    expect(inner.style.width).toBe((document.querySelector(".employment-timeline-graph") as HTMLElement).style.width);
    act(() => scrollTrack(420));
    expect(inner.style.transform).toBe("translateX(-420px)");
  });
});

describe("selected-date marker", () => {
  it("starts on the given date, labelled, with a line through the rows", () => {
    renderGraph();
    const handle = screen.getByRole("slider", { name: "Selected date (staffing preview)" });
    expect(handle).toHaveTextContent("May 10, 2027");
    expect(handle).toHaveAttribute("aria-valuetext", "May 10, 2027 (today)");
    expect(handle).toHaveTextContent("Today");
    expect(wrap().querySelector(".employment-timeline-selected-line")).toBeInTheDocument();
    expect(wrap().querySelector(".employment-timeline-today-marker")).toBeInTheDocument(); // red line unchanged
  });

  it("clicking the lane after zooming and scrolling picks the day under the pointer", () => {
    const { ref, onSelectedDateChange } = renderGraph();
    act(() => ref.current!.zoomIn());
    act(() => ref.current!.zoomIn());
    act(() => scrollTrack(600));
    const x = 237;
    fireEvent.pointerDown(lane(), { button: 0, pointerId: 1, clientX: VIEWPORT_LEFT + x });
    expect(onSelectedDateChange).toHaveBeenLastCalledWith(dayAt(600 + x));
    fireEvent.pointerMove(lane(), { pointerId: 1, clientX: VIEWPORT_LEFT + x + pxPerDay() * 10 });
    expect(onSelectedDateChange).toHaveBeenLastCalledWith(dayAt(600 + x + pxPerDay() * 10));
    fireEvent.pointerUp(lane(), { pointerId: 1 });
    onSelectedDateChange.mockClear();
    fireEvent.pointerMove(lane(), { pointerId: 1, clientX: VIEWPORT_LEFT + 900 });
    expect(onSelectedDateChange).not.toHaveBeenCalled(); // drag ended
  });

  it("grabbing the handle off-centre doesn't jump; moving drags by whole days", () => {
    const { onSelectedDateChange } = renderGraph();
    const ppd = pxPerDay();
    const centre = (129 + 0.5) * ppd; // 2027-05-10 is day index 129
    const handle = screen.getByRole("slider");
    fireEvent.pointerDown(handle, { button: 0, pointerId: 2, clientX: VIEWPORT_LEFT + centre + 30 });
    expect(onSelectedDateChange).not.toHaveBeenCalled();
    fireEvent.pointerMove(handle, { pointerId: 2, clientX: VIEWPORT_LEFT + centre + 30 + ppd * 3 });
    expect(onSelectedDateChange).toHaveBeenLastCalledWith("2027-05-13");
    fireEvent.pointerUp(handle, { pointerId: 2 });
  });

  it("ignores right/middle buttons", () => {
    const { onSelectedDateChange } = renderGraph();
    fireEvent.pointerDown(lane(), { button: 1, pointerId: 3, clientX: VIEWPORT_LEFT + 50 });
    fireEvent.pointerDown(lane(), { button: 2, pointerId: 4, clientX: VIEWPORT_LEFT + 50 });
    expect(onSelectedDateChange).not.toHaveBeenCalled();
  });

  it("keyboard: Left/Right one day, Shift a week, clamped to the range", () => {
    const { onSelectedDateChange, rerender } = renderGraph();
    const handle = screen.getByRole("slider");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(onSelectedDateChange).toHaveBeenLastCalledWith("2027-05-11");
    fireEvent.keyDown(handle, { key: "ArrowLeft", shiftKey: true });
    expect(onSelectedDateChange).toHaveBeenLastCalledWith("2027-05-03");
    rerender(
      <EmploymentTimelineGraph
        employees={[employee()]}
        range={RANGE}
        today="2027-05-10"
        canEdit
        scrollToTodayToken={0}
        onEditDates={vi.fn()}
        selectedDate="2027-12-31"
        onSelectedDateChange={onSelectedDateChange}
      />
    );
    onSelectedDateChange.mockClear();
    fireEvent.keyDown(screen.getByRole("slider"), { key: "ArrowRight" });
    expect(onSelectedDateChange).not.toHaveBeenCalled(); // already the last day
  });

  it("a date outside the displayed range draws no marker (and isn't changed)", () => {
    const { onSelectedDateChange } = renderGraph({ selectedDate: "2028-03-01" });
    expect(screen.queryByRole("slider")).not.toBeInTheDocument();
    expect(document.querySelector(".employment-timeline-graph-wrap .employment-timeline-selected-line, .employment-timeline-header .employment-timeline-selected-line")).toBeNull();
    expect(onSelectedDateChange).not.toHaveBeenCalled();
  });

  it("bars still open the right editor; the marker writes nothing", () => {
    const { onEditDates, onEditPlannedPeriod, onSelectedDateChange } = renderGraph({ selectedDate: "2027-09-15" });
    fireEvent.click(screen.getByRole("button", { name: "1. Alice Smith: edit planned period 2027-09-01 to 2027-12-31" }));
    expect(onEditPlannedPeriod).toHaveBeenCalledWith(expect.objectContaining({ id: "e1" }), "p2");
    fireEvent.click(screen.getByRole("button", { name: "2. Bob Smith: edit employment dates" }));
    expect(onEditDates).toHaveBeenCalledWith(expect.objectContaining({ id: "e2" }));
    expect(onSelectedDateChange).not.toHaveBeenCalled();
  });

  it("the Today tag only appears when the selected date is today", () => {
    renderGraph({ selectedDate: "2027-08-02" });
    const handle = screen.getByRole("slider");
    expect(handle).not.toHaveTextContent("Today");
    expect(handle).toHaveAttribute("aria-valuetext", "August 2, 2027");
  });
});

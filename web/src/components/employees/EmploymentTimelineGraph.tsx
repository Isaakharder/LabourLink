import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import {
  buildTimelineScale,
  computeBarPosition,
  computeFitAllPxPerDay,
  computePlannedPosition,
  computeRowLayout,
  computeVacationPosition,
  dateAtTrackPx,
  describeTimelineEnd,
  formatLongDate,
  formatShortDate,
  isDateInRange,
  MAX_PX_PER_DAY,
  percentInRange,
  pinnedYearLabel,
  rangeDayCount,
  selectedDatePercent,
  TimelineRange,
  addDaysStr,
  daysBetweenDateStrs,
} from "../../lib/employmentTimeline";
import { DATE_FIELD_LABELS, EmploymentTimelineEmployee, TIMELINE_BAR_LABEL_TEXT, TimelineBarLabel } from "../../lib/employmentPeriodTypes";
import { draftOverlaps, PlannedPeriod } from "../../lib/plannedPeriods";

interface EmploymentTimelineGraphProps {
  // Already filtered, in displayed order — row n is numbered n.
  employees: EmploymentTimelineEmployee[];
  range: TimelineRange;
  today: string;
  canEdit: boolean;
  // Incremented by the Today button — this component scrolls the today
  // line into view in response.
  scrollToTodayToken: number;
  // Reported after every zoom-affecting change so the toolbar's +/-
  // buttons can disable themselves at the true limits.
  onZoomLimitsChange?: (canZoomIn: boolean, canZoomOut: boolean) => void;
  // Opens the employment-dates editor (read-only for a viewer who can't edit).
  onEditDates: (employee: EmploymentTimelineEmployee) => void;
  // Opens the same editor on one planned period.
  onEditPlannedPeriod?: (employee: EmploymentTimelineEmployee, plannedPeriodId: string) => void;
  // The orange "Selected date" marker (staffing preview, read-only). Absent
  // = no marker. Moving it only calls onSelectedDateChange — it never edits
  // anything.
  selectedDate?: string;
  onSelectedDateChange?: (date: string) => void;
  // Incremented to scroll the selected date into view.
  scrollToSelectedToken?: number;
}

export interface EmploymentTimelineGraphHandle {
  zoomIn(): void;
  zoomOut(): void;
  // Resets to the exact "entire range fits the available width" density.
  fitAll(): void;
}

function barStateClass(label: TimelineBarLabel): string {
  if (label === "completed") return "employment-timeline-bar-completed";
  if (label === "permitExpired") return "employment-timeline-bar-permit-expired";
  if (label === "ongoing") return "employment-timeline-bar-ongoing";
  return "employment-timeline-bar-current"; // "employed" — a real, future end date
}

// Pixels from the date track's visible edge where dragging the marker
// starts scrolling the track along with it.
const MARKER_EDGE_SCROLL_PX = 24;
const MARKER_EDGE_SCROLL_STEP_PX = 16;

const LEGEND: { className: string; label: string }[] = [
  { className: "employment-timeline-bar-current", label: "Employed (ends on End Different Date or permit expiry)" },
  { className: "employment-timeline-bar-ongoing", label: "Ongoing (no end date)" },
  { className: "employment-timeline-bar-permit-expired", label: "Permit expired" },
  { className: "employment-timeline-bar-completed", label: "Finished (End Different Date reached)" },
  { className: "employment-timeline-vacation", label: "Vacation (still employed)" },
  { className: "employment-timeline-bar-planned", label: "Planned (planning only, not confirmed)" },
];

// Sub-lanes: a row with overlapping periods grows to fit them, each lane
// this tall (bar plus gap); a row without overlaps keeps the normal height.
const LANE_PX = 18;
const LANE_BAR_PX = 15;
const LANE_PAD_PX = 4;
function rowHeightPx(laneCount: number): number | undefined {
  return laneCount > 1 ? LANE_PAD_PX * 2 + laneCount * LANE_PX - (LANE_PX - LANE_BAR_PX) : undefined;
}
function laneStyle(laneCount: number, lane: number): { top?: string; height?: string } {
  return laneCount > 1 ? { top: `${LANE_PAD_PX + lane * LANE_PX}px`, height: `${LANE_BAR_PX}px` } : {};
}

function plannedTooltip(number: number, emp: EmploymentTimelineEmployee, plan: PlannedPeriod, overlapsWith: number[]): string {
  const plans = emp.plannedPeriods ?? [];
  const position = plans.findIndex((p) => p.id === plan.id) + 1;
  return [
    `${number}. ${emp.firstName} ${emp.lastName} — Planned period ${position} of ${plans.length}`,
    `Planned Start Date: ${plan.startDate}`,
    `Planned End Date: ${plan.endDate}`,
    overlapsWith.length ? `Overlaps planned period ${overlapsWith.join(" and ")}` : null,
    "Planning only: not a confirmed employment or approved work permit.",
  ]
    .filter(Boolean)
    .join("\n");
}

function vacationText(emp: EmploymentTimelineEmployee): string {
  return `Vacation: ${emp.vacationStartDate} – ${emp.vacationEndDate}`;
}

function barTooltip(number: number, emp: EmploymentTimelineEmployee, clipped: boolean): string {
  const name = `${emp.firstName} ${emp.lastName}`;
  return [
    `${number}. ${name} — ${emp.timelineLabel ? TIMELINE_BAR_LABEL_TEXT[emp.timelineLabel] : ""}`,
    `${DATE_FIELD_LABELS.startDate}: ${emp.employmentStartDate}${clipped ? " (before the displayed range)" : ""}`,
    `${DATE_FIELD_LABELS.workPermitExpiryDate}: ${emp.workPermitExpiryDate ?? "—"}`,
    `${DATE_FIELD_LABELS.endDifferentDate}: ${emp.endDifferentDate ?? "—"}`,
    emp.vacationStartDate ? vacationText(emp) : null,
    `Timeline ends: ${describeTimelineEnd(emp)}`,
    emp.employmentType ? `Type: ${emp.employmentType}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

// Zoom step multiplier per click/wheel-notch.
const ZOOM_STEP_FACTOR = 1.6;
// Float drift guard when comparing densities.
const ZOOM_EPSILON = 0.001;

export const EmploymentTimelineGraph = forwardRef<EmploymentTimelineGraphHandle, EmploymentTimelineGraphProps>(function EmploymentTimelineGraph(
  {
    employees,
    range,
    today,
    canEdit,
    scrollToTodayToken,
    onZoomLimitsChange,
    onEditDates,
    onEditPlannedPeriod,
    selectedDate,
    onSelectedDateChange,
    scrollToSelectedToken = 0,
  },
  ref
) {
  const rangeDays = rangeDayCount(range);

  const wrapRef = useRef<HTMLDivElement>(null);
  const [containerWidthPx, setContainerWidthPx] = useState(0);
  // Layout effect: measured before the first paint, so the very first frame
  // already uses the real width (no flash of a mis-scaled header).
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    setContainerWidthPx(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return; // jsdom/older-browser fallback: static initial width only
    const observer = new ResizeObserver((entries) => setContainerWidthPx(entries[0]?.contentRect.width ?? el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const fitAllPxPerDay = computeFitAllPxPerDay(rangeDays, containerWidthPx || 1);
  // Mirrors fitAllPxPerDay on every render for zoomByFactor to read — that
  // function is exposed through useImperativeHandle with a stable (empty)
  // dependency array (see below), so it must never close over a value that
  // can go stale; a ref updated unconditionally every render never does.
  const fitAllPxPerDayRef = useRef(fitAllPxPerDay);
  fitAllPxPerDayRef.current = fitAllPxPerDay;

  // null = "auto-fit" (track fitAllPxPerDay as the range/container change,
  // e.g. a filter narrows the employee set) — the moment the user zooms
  // in/out it becomes a concrete density and stops auto-following, until
  // Full timeline/fitAll() explicitly returns it to auto.
  const [manualPxPerDay, setManualPxPerDay] = useState<number | null>(null);
  const pxPerDay = manualPxPerDay ?? fitAllPxPerDay;

  const canZoomOut = pxPerDay > fitAllPxPerDay + ZOOM_EPSILON;
  const canZoomIn = pxPerDay < MAX_PX_PER_DAY - ZOOM_EPSILON;
  useEffect(() => {
    onZoomLimitsChange?.(canZoomIn, canZoomOut);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canZoomIn, canZoomOut, onZoomLimitsChange]);

  // Keeps the date under a fixed viewport offset stationary across a zoom
  // change — set right before changing pxPerDay, consumed by the layout
  // effect below once the new (wider/narrower) track has actually rendered.
  const pendingAnchorRef = useRef<{ dayOffsetFromStart: number; viewportOffsetPx: number } | null>(null);

  // Takes a MULTIPLIER (not an absolute target density) and applies it via
  // React's functional setState form — computing the new value from
  // whatever the CURRENT state actually is when the update is applied,
  // rather than from a `pxPerDay` closed over at call time. That matters
  // because React batches state updates: several zoomIn()/zoomOut() calls
  // fired in the same tick (e.g. a fast double-click, or a burst of wheel
  // notches) would otherwise all compute their clamped result from the
  // SAME stale pre-batch density and collapse to a single step instead of
  // compounding.
  function zoomByFactor(factor: number, viewportOffsetPx: number) {
    const wrap = wrapRef.current;
    if (!wrap) return;
    setManualPxPerDay((prevManual) => {
      const floor = fitAllPxPerDayRef.current;
      const current = prevManual ?? floor;
      const clamped = Math.min(MAX_PX_PER_DAY, Math.max(floor, current * factor));
      if (Math.abs(clamped - current) < ZOOM_EPSILON) return prevManual;
      const absoluteX = wrap.scrollLeft + viewportOffsetPx;
      pendingAnchorRef.current = { dayOffsetFromStart: absoluteX / current, viewportOffsetPx };
      return clamped;
    });
  }

  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const anchor = pendingAnchorRef.current;
    if (!wrap || !anchor) return;
    pendingAnchorRef.current = null;
    wrap.scrollLeft = Math.max(0, anchor.dayOffsetFromStart * pxPerDay - anchor.viewportOffsetPx);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pxPerDay]);

  useImperativeHandle(
    ref,
    () => ({
      zoomIn: () => zoomByFactor(ZOOM_STEP_FACTOR, (wrapRef.current?.clientWidth ?? 0) / 2),
      zoomOut: () => zoomByFactor(1 / ZOOM_STEP_FACTOR, (wrapRef.current?.clientWidth ?? 0) / 2),
      fitAll: () => setManualPxPerDay(null),
    }),
    []
  );

  // Ctrl/Cmd+wheel (also how trackpad pinch-to-zoom is reported by
  // Chrome/Firefox) zooms anchored on the pointer position — "Zoom around
  // the pointer position when possible." A plain wheel (no modifier,
  // including a two-finger trackpad swipe's deltaX) is left completely
  // alone: overflow-x: auto already scrolls it natively, no JS needed.
  function handleWheel(e: ReactWheelEvent<HTMLDivElement>) {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const wrap = wrapRef.current;
    if (!wrap) return;
    const viewportOffsetPx = e.clientX - wrap.getBoundingClientRect().left;
    const factor = e.deltaY < 0 ? ZOOM_STEP_FACTOR : 1 / ZOOM_STEP_FACTOR;
    zoomByFactor(factor, viewportOffsetPx);
  }

  // -- middle-mouse panning -------------------------------------------
  // Direct-manipulation panning: dragging left moves the CONTENT left (as
  // if grabbing the timeline itself), revealing later dates; dragging
  // right reveals earlier dates. Pointer Events (not plain mouse events)
  // so setPointerCapture keeps the drag smooth even if the cursor briefly
  // leaves the wrap mid-drag.
  const panStateRef = useRef<{ startClientX: number; startScrollLeft: number; pointerId: number } | null>(null);
  // Sticks at true for one click cycle after a real drag — a capture-phase
  // click handler below reads it to swallow the click a drag shouldn't
  // have produced, then clears it, rather than a bar's own onClick needing
  // to know anything about panning.
  const didDragRef = useRef(false);
  const DRAG_THRESHOLD_PX = 4;

  function handlePointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 1) return; // middle button only — left-click/tap behavior (bar clicks, native touch scroll) is untouched
    e.preventDefault(); // suppresses the browser's own middle-click autoscroll mode, scoped to this element only
    const wrap = wrapRef.current;
    if (!wrap) return;
    wrap.setPointerCapture(e.pointerId);
    panStateRef.current = { startClientX: e.clientX, startScrollLeft: wrap.scrollLeft, pointerId: e.pointerId };
    wrap.style.cursor = "grabbing";
    wrap.style.userSelect = "none";
  }

  function handlePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const pan = panStateRef.current;
    const wrap = wrapRef.current;
    if (!pan || !wrap || pan.pointerId !== e.pointerId) return;
    const dx = e.clientX - pan.startClientX;
    if (Math.abs(dx) > DRAG_THRESHOLD_PX) didDragRef.current = true;
    wrap.scrollLeft = pan.startScrollLeft - dx;
  }

  function endPan(e: ReactPointerEvent<HTMLDivElement>) {
    const pan = panStateRef.current;
    const wrap = wrapRef.current;
    if (!pan || pan.pointerId !== e.pointerId) return;
    wrap?.releasePointerCapture(e.pointerId);
    panStateRef.current = null;
    if (wrap) {
      wrap.style.cursor = "";
      wrap.style.userSelect = "";
    }
  }

  // Capture phase: runs before the click would otherwise reach a bar's own
  // onClick, so a drag that happened to end over a bar never opens its
  // editor. Middle-button drags don't produce a `click` at all in normal
  // browser behavior (click is primary-button-only) — this is a deliberate
  // extra safety net for the requirement, not a workaround for an observed
  // false click.
  function handleClickCapture(e: ReactMouseEvent<HTMLDivElement>) {
    if (didDragRef.current) {
      didDragRef.current = false;
      e.stopPropagation();
      e.preventDefault();
    }
  }

  // Horizontal scroll offset of the date track, for the pinned year label.
  const [scrollLeftPx, setScrollLeftPx] = useState(0);

  const todayAnchorRef = useRef<HTMLDivElement>(null);
  const prevTokenRef = useRef(scrollToTodayToken);
  useEffect(() => {
    if (scrollToTodayToken !== prevTokenRef.current) {
      prevTokenRef.current = scrollToTodayToken;
      todayAnchorRef.current?.scrollIntoView?.({ inline: "center", block: "nearest" });
    }
  }, [scrollToTodayToken]);

  // -- sticky header ----------------------------------------------------
  // The year/month rows (and the marker lane) live in their own strip above
  // the rows, outside the horizontally scrolling track, so position: sticky
  // works against the page's real scroll container (.app-content). The
  // strip's content is shifted by the track's scrollLeft on every scroll
  // event, in the same frame, so dates, gridlines and bars stay aligned.
  const headerInnerRef = useRef<HTMLDivElement>(null);
  const headerViewportRef = useRef<HTMLDivElement>(null);
  function handleTrackScroll(scrollLeft: number) {
    if (headerInnerRef.current) headerInnerRef.current.style.transform = `translateX(${-scrollLeft}px)`;
    setScrollLeftPx(scrollLeft);
  }
  // Wheel over the header: Ctrl/Cmd zooms (like the track); a horizontal
  // wheel/trackpad swipe scrolls the track. A plain vertical wheel is left
  // alone so the page still scrolls.
  function handleHeaderWheel(e: ReactWheelEvent<HTMLDivElement>) {
    if (e.ctrlKey || e.metaKey) {
      handleWheel(e);
      return;
    }
    const wrap = wrapRef.current;
    const dx = e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX;
    if (wrap && dx !== 0) wrap.scrollLeft += dx;
  }

  // -- selected-date marker (read-only staffing preview) ------------------
  const trackPxPerDay = Math.max(rangeDays * pxPerDay, 1) / rangeDays;
  const selectedRef = useRef(selectedDate);
  selectedRef.current = selectedDate;
  const markerDragRef = useRef<{ pointerId: number; grabOffsetPx: number } | null>(null);
  const handleRef = useRef<HTMLButtonElement>(null);

  function setSelected(date: string) {
    if (date !== selectedRef.current) {
      selectedRef.current = date;
      onSelectedDateChange?.(date);
    }
  }
  // Track x (px from the track's left edge) under a viewport x.
  function trackXAt(clientX: number): number {
    const vp = headerViewportRef.current;
    const wrap = wrapRef.current;
    if (!vp || !wrap) return 0;
    return clientX - vp.getBoundingClientRect().left + wrap.scrollLeft;
  }
  function selectedCenterPx(date: string): number {
    return (daysBetweenDateStrs(range.start, date) + 0.5) * trackPxPerDay;
  }
  // Scrolls the track (never the header) so the selected day is visible.
  function revealSelected(date: string, center: boolean) {
    const wrap = wrapRef.current;
    if (!wrap || !isDateInRange(date, range)) return;
    const x = selectedCenterPx(date);
    if (center) wrap.scrollLeft = Math.max(0, x - wrap.clientWidth / 2);
    else if (x < wrap.scrollLeft + MARKER_EDGE_SCROLL_PX) wrap.scrollLeft = Math.max(0, x - MARKER_EDGE_SCROLL_PX * 2);
    else if (x > wrap.scrollLeft + wrap.clientWidth - MARKER_EDGE_SCROLL_PX) wrap.scrollLeft = x - wrap.clientWidth + MARKER_EDGE_SCROLL_PX * 2;
  }

  // Primary button / touch / pen on the marker lane: on the handle it picks
  // the handle up where it was grabbed (no jump); anywhere else in the lane
  // it moves the marker there. Dragging snaps to whole days.
  function handleMarkerPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (!onSelectedDateChange || e.button !== 0) return;
    e.preventDefault();
    const x = trackXAt(e.clientX);
    const onHandle = (e.target as Element).closest?.(".employment-timeline-selected-handle") !== null;
    const grabOffsetPx = onHandle && selectedRef.current ? x - selectedCenterPx(selectedRef.current) : 0;
    markerDragRef.current = { pointerId: e.pointerId, grabOffsetPx };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    handleRef.current?.focus({ preventScroll: true });
    if (!onHandle) setSelected(dateAtTrackPx(range, trackPxPerDay, x));
  }
  function handleMarkerPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = markerDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const vp = headerViewportRef.current;
    const wrap = wrapRef.current;
    if (vp && wrap) {
      const rect = vp.getBoundingClientRect();
      if (e.clientX > rect.right - MARKER_EDGE_SCROLL_PX) wrap.scrollLeft += MARKER_EDGE_SCROLL_STEP_PX;
      else if (e.clientX < rect.left + MARKER_EDGE_SCROLL_PX) wrap.scrollLeft -= MARKER_EDGE_SCROLL_STEP_PX;
    }
    setSelected(dateAtTrackPx(range, trackPxPerDay, trackXAt(e.clientX) - drag.grabOffsetPx));
  }
  function endMarkerDrag(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = markerDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    markerDragRef.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  }
  // Left/Right: one day (Shift: one week), within the displayed range.
  function handleMarkerKeyDown(e: React.KeyboardEvent<HTMLButtonElement>) {
    if (!selectedDate) return;
    const step = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (step === 0) return;
    e.preventDefault();
    let next = addDaysStr(selectedDate, step * (e.shiftKey ? 7 : 1));
    if (next < range.start) next = range.start;
    if (next > range.end) next = range.end;
    setSelected(next);
    revealSelected(next, false);
  }

  const prevSelectedTokenRef = useRef(scrollToSelectedToken);
  useEffect(() => {
    if (scrollToSelectedToken !== prevSelectedTokenRef.current) {
      prevSelectedTokenRef.current = scrollToSelectedToken;
      if (selectedDate) revealSelected(selectedDate, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollToSelectedToken, range.start, range.end]);

  const selectedInRange = selectedDate !== undefined && isDateInRange(selectedDate, range);
  const selectedPercent = selectedInRange ? selectedDatePercent(selectedDate!, range) : 0;
  const selectedIsToday = selectedDate === today;
  // Keep the handle's label inside the track near either end.
  const selectedCenter = selectedInRange ? selectedCenterPx(selectedDate!) : 0;
  const handleAlign =
    selectedCenter < 70 ? " employment-timeline-selected-handle-start" : selectedCenter > Math.max(rangeDays * pxPerDay, 1) - 70 ? " employment-timeline-selected-handle-end" : "";

  const scale = buildTimelineScale(range, pxPerDay);
  const pinnedYear = pinnedYearLabel(range, pxPerDay, scrollLeftPx);
  const todayInRange = today >= range.start && today <= range.end;
  const todayLeftPercent = percentInRange(today, range);
  const trackWidthPx = Math.max(rangeDays * pxPerDay, 1);
  const hasMinorRow = scale.minor !== null;
  const layouts = employees.map(computeRowLayout);

  return (
    <div className={`employment-timeline-graph-outer${hasMinorRow ? " employment-timeline-has-minor-row" : ""}`}>
      {/* Sticky header: the employee-column heading plus the date scale and
          the selected-date marker lane, frozen while the page scrolls. */}
      <div className="employment-timeline-header" onWheel={handleHeaderWheel}>
        <div className="employment-timeline-rowheads-header">
          <span className="employment-timeline-rowhead-number">#</span>
          <span>Employee</span>
        </div>
        <div ref={headerViewportRef} className="employment-timeline-header-viewport">
          <div
            ref={headerInnerRef}
            className="employment-timeline-header-inner"
            style={{ width: `${trackWidthPx}px`, transform: `translateX(${-scrollLeftPx}px)` }}
          >
            <div className="employment-timeline-scale">
              <div className="employment-timeline-scale-row employment-timeline-scale-years">
                {scale.years.map((seg) => (
                  <div
                    key={seg.key}
                    className={`employment-timeline-scale-cell${seg.isBoundary ? " employment-timeline-scale-boundary" : ""}`}
                    style={{ left: `${seg.leftPercent}%`, width: `${seg.widthPercent}%` }}
                    data-date={seg.key}
                  >
                    {seg.showLabel && seg.label}
                  </div>
                ))}
                {pinnedYear && (
                  // Keeps the year visible while scrolled into the middle of it.
                  <div className="employment-timeline-scale-pinned-year" style={{ left: `${scrollLeftPx}px` }}>
                    {pinnedYear}
                  </div>
                )}
              </div>
              <div className="employment-timeline-scale-row employment-timeline-scale-months">
                {scale.months.map((seg) => (
                  <div
                    key={seg.key}
                    className={`employment-timeline-scale-cell${seg.isBoundary ? " employment-timeline-scale-boundary" : ""}`}
                    style={{ left: `${seg.leftPercent}%`, width: `${seg.widthPercent}%` }}
                    data-date={seg.key}
                  >
                    {seg.showLabel && seg.label}
                  </div>
                ))}
              </div>
              {scale.minor && (
                <div className="employment-timeline-scale-row employment-timeline-scale-minor">
                  {scale.minor.marks.map((m) => (
                    <div key={m.key} className="employment-timeline-scale-tick" style={{ left: `${m.leftPercent}%` }} data-date={m.key}>
                      {m.label}
                    </div>
                  ))}
                </div>
              )}
            </div>
            {onSelectedDateChange && (
              <div
                className="employment-timeline-marker-lane"
                onPointerDown={handleMarkerPointerDown}
                onPointerMove={handleMarkerPointerMove}
                onPointerUp={endMarkerDrag}
                onPointerCancel={endMarkerDrag}
                title="Drag the orange handle (or click here) to preview staffing on a date"
              >
                {todayInRange && (
                  <div className="employment-timeline-today-marker" style={{ left: `${todayLeftPercent}%` }} title={`Today, ${today}`} aria-hidden="true" />
                )}
                {selectedInRange && (
                  <button
                    ref={handleRef}
                    type="button"
                    role="slider"
                    className={`employment-timeline-selected-handle${selectedIsToday ? " employment-timeline-selected-handle-today" : ""}${handleAlign}`}
                    style={{ left: `${selectedPercent}%` }}
                    aria-label="Selected date (staffing preview)"
                    aria-valuemin={0}
                    aria-valuemax={rangeDays - 1}
                    aria-valuenow={daysBetweenDateStrs(range.start, selectedDate!)}
                    aria-valuetext={`${formatLongDate(selectedDate!)}${selectedIsToday ? " (today)" : ""}`}
                    title="Selected date: drag, or use Left/Right arrow keys (Shift for a week). Preview only — changes no employee data."
                    onKeyDown={handleMarkerKeyDown}
                    onFocus={() => selectedDate && revealSelected(selectedDate, false)}
                    data-date={selectedDate}
                  >
                    <span className="employment-timeline-selected-handle-grip" aria-hidden="true" />
                    {formatShortDate(selectedDate!)}
                    {selectedIsToday && <span className="employment-timeline-selected-handle-today-tag">Today</span>}
                  </button>
                )}
              </div>
            )}
            {selectedInRange && <div className="employment-timeline-selected-line employment-timeline-selected-line-header" style={{ left: `${selectedPercent}%` }} aria-hidden="true" />}
          </div>
        </div>
      </div>

      <div className="employment-timeline-body">
        {/* Numbers and names: a separate panel that is never inside the
            horizontally scrolling element, so it can't drift at long scroll
            distances (a sticky column inside the scroller once did). Its
            header and rows use the same fixed heights as the date track's,
            so row n here always lines up with bar n. */}
        <div className="employment-timeline-rowheads">
          {employees.map((emp, i) => {
            const name = `${emp.firstName} ${emp.lastName}`;
            const height = rowHeightPx(layouts[i].laneCount);
            return (
              <div
                key={emp.id}
                className="employment-timeline-rowhead"
                data-employee-id={emp.id}
                style={height ? { height: `${height}px` } : undefined}
              >
                <span className="employment-timeline-rowhead-number">{i + 1}</span>
                <span className="employment-timeline-rowhead-name" title={emp.plannedOnly ? `${name} (inactive)` : name}>
                  {name}
                </span>
                {emp.plannedOnly && (
                  <span className="employment-timeline-rowhead-tag" title="Inactive: shown for planned periods only. Nothing reactivates them.">
                    Inactive
                  </span>
                )}
              </div>
            );
          })}
        </div>

        <div
          ref={wrapRef}
          className="employment-timeline-graph-wrap"
          onWheel={handleWheel}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endPan}
          onPointerCancel={endPan}
          onClickCapture={handleClickCapture}
          onScroll={(e) => handleTrackScroll(e.currentTarget.scrollLeft)}
        >
          <div className="employment-timeline-graph" style={{ width: `${trackWidthPx}px` }}>
            {/* One gridline per month start (stronger on January 1) through
                every row, in the same coordinates as the bars. */}
            <div className="employment-timeline-grid" aria-hidden="true">
              {scale.months
                .filter((seg) => seg.isBoundary)
                .map((seg) => (
                  <div
                    key={seg.key}
                    className={`employment-timeline-gridline${seg.key.endsWith("-01-01") ? " employment-timeline-gridline-year" : ""}`}
                    style={{ left: `${seg.leftPercent}%` }}
                    data-date={seg.key}
                  />
                ))}
              {todayInRange && (
                <div
                  ref={todayAnchorRef}
                  className="employment-timeline-today-marker"
                  style={{ left: `${todayLeftPercent}%` }}
                  title={`Today, ${today}`}
                />
              )}
              {selectedInRange && (
                // Through every row (not clickable: bars underneath stay clickable).
                <div
                  className={`employment-timeline-selected-line${selectedIsToday ? " employment-timeline-selected-line-today" : ""}`}
                  style={{ left: `${selectedPercent}%` }}
                  title={`Selected date: ${selectedDate}`}
                />
              )}
            </div>

            {employees.map((emp, i) => {
              const number = i + 1;
              const name = `${emp.firstName} ${emp.lastName}`;
              const layout = layouts[i];
              const height = rowHeightPx(layout.laneCount);
              const pos = emp.plannedOnly ? null : computeBarPosition(emp, range);
              const vacation = pos?.inRange ? computeVacationPosition(emp, range) : null;
              const confirmedStyle = laneStyle(layout.laneCount, layout.confirmedLane ?? 0);
              const overlaps = draftOverlaps(emp.plannedPeriods ?? []);
              return (
                <div
                  key={emp.id}
                  className={`employment-timeline-track${layout.laneCount > 1 ? " employment-timeline-track-lanes" : ""}`}
                  data-employee-id={emp.id}
                  data-lanes={layout.laneCount}
                  style={height ? { height: `${height}px` } : undefined}
                >
                  {layout.plans.map(({ plan, lane }) => {
                    const p = computePlannedPosition(plan, range);
                    if (!p.inRange) return null;
                    const idx = (emp.plannedPeriods ?? []).findIndex((x) => x.id === plan.id);
                    return (
                      <button
                        key={plan.id}
                        type="button"
                        className="employment-timeline-bar employment-timeline-bar-planned"
                        style={{ left: `${p.leftPercent}%`, width: `${p.widthPercent}%`, ...laneStyle(layout.laneCount, lane) }}
                        onClick={() => onEditPlannedPeriod?.(emp, plan.id)}
                        aria-label={`${number}. ${name}: ${canEdit ? "edit" : "view"} planned period ${plan.startDate} to ${plan.endDate}`}
                        title={plannedTooltip(number, emp, plan, overlaps[idx] ?? [])}
                        data-planned-period-id={plan.id}
                        data-start={plan.startDate}
                        data-end={plan.endDate}
                        data-lane={lane}
                      >
                        {p.clippedStart && (
                          <span className="employment-timeline-bar-clip-notch" aria-hidden="true">
                            ◀
                          </span>
                        )}
                        <span className="employment-timeline-bar-label">Planned</span>
                      </button>
                    );
                  })}
                  {emp.plannedOnly ? null : !pos ? (
                    // Nothing to draw from (no Employment Start Date) — a
                    // full-width dashed row that opens the editor to fix it.
                    <button
                      type="button"
                      className="employment-timeline-bar employment-timeline-bar-missing-dates"
                      style={{ left: "0%", width: "100%", ...confirmedStyle }}
                      disabled={!canEdit}
                      onClick={canEdit ? () => onEditDates(emp) : undefined}
                      aria-label={`${number}. ${name}: add an Employment Start Date`}
                      title={`${number}. ${name} — no Employment Start Date recorded`}
                    >
                      <span className="employment-timeline-bar-label">Missing Employment Start Date</span>
                    </button>
                  ) : (
                    <>
                      {emp.workPermit && emp.workPermit.expiryDate >= range.start && emp.workPermit.expiryDate <= range.end && (
                        <div
                          className="employment-timeline-permit-marker"
                          style={{ left: `${percentInRange(emp.workPermit.expiryDate, range)}%` }}
                          title={`Work permit expires ${emp.workPermit.expiryDate}`}
                          aria-label={`Work permit expires ${emp.workPermit.expiryDate}`}
                        />
                      )}
                      {pos.inRange && (
                        <button
                          type="button"
                          className={`employment-timeline-bar ${barStateClass(emp.timelineLabel ?? "ongoing")}`}
                          style={{ left: `${pos.leftPercent}%`, width: `${pos.widthPercent}%`, ...confirmedStyle }}
                          onClick={() => onEditDates(emp)}
                          aria-label={`${number}. ${name}: ${canEdit ? "edit" : "view"} employment dates`}
                          title={barTooltip(number, emp, pos.clippedStart)}
                          data-start={emp.employmentStartDate ?? undefined}
                          data-end={emp.timelineEndDate ?? "ongoing"}
                        >
                          {vacation && (
                            // Translucent orange over the blue bar (still employed), in the
                            // bar's own day slots; month lines continue through it.
                            <span
                              className="employment-timeline-vacation"
                              style={{
                                left: `${((vacation.leftPercent - pos.leftPercent) / pos.widthPercent) * 100}%`,
                                width: `${(vacation.widthPercent / pos.widthPercent) * 100}%`,
                              }}
                              title={`${vacationText(emp)} (still employed)`}
                              data-vacation-start={emp.vacationStartDate ?? undefined}
                              data-vacation-end={emp.vacationEndDate ?? undefined}
                            >
                              {vacation.monthLines.map((line) => (
                                <span
                                  key={line.key}
                                  className="employment-timeline-vacation-gridline"
                                  style={{ left: `${line.leftPercentOfSegment}%` }}
                                  aria-hidden="true"
                                />
                              ))}
                            </span>
                          )}
                          {pos.clippedStart && (
                            <span className="employment-timeline-bar-clip-notch" aria-hidden="true">
                              ◀
                            </span>
                          )}
                          <span className="employment-timeline-bar-label">{emp.timelineLabel ? TIMELINE_BAR_LABEL_TEXT[emp.timelineLabel] : ""}</span>
                        </button>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <div className="employment-timeline-legend">
        {LEGEND.map((item) => (
          <span key={item.className} className="employment-timeline-legend-item">
            <span className={`employment-timeline-legend-swatch ${item.className}`} aria-hidden="true" />
            {item.label}
          </span>
        ))}
        <span className="employment-timeline-legend-item">
          <span className="employment-timeline-permit-marker employment-timeline-legend-marker" aria-hidden="true" />
          Work permit expiry
        </span>
        <span className="employment-timeline-legend-item">
          <span className="employment-timeline-today-marker employment-timeline-legend-marker" aria-hidden="true" />
          Today
        </span>
        {onSelectedDateChange && (
          <span className="employment-timeline-legend-item">
            <span className="employment-timeline-selected-line employment-timeline-legend-marker" aria-hidden="true" />
            Selected date (drag the orange handle; preview only)
          </span>
        )}
        <span className="employment-timeline-legend-item">
          <span className="employment-timeline-bar-clip-notch employment-timeline-legend-marker" aria-hidden="true">
            ◀
          </span>
          Continues before the displayed range
        </span>
      </div>
    </div>
  );
});

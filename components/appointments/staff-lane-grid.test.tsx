// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StaffLaneGrid } from "./staff-lane-grid";
import type { AppointmentListItem } from "@/lib/actions/appointment";
import type { LaneStaff } from "./lane-staff";

// Asia/Karachi is UTC+5 with no DST; 04:00Z = 09:00 local.
const TZ = "Asia/Karachi";
const DAY = new Date("2026-08-17T04:00:00Z");

// Minimal AppointmentListItem fixture — only the fields the grid actually reads at render time.
function makeAppt(over: Partial<AppointmentListItem> = {}): AppointmentListItem {
  return {
    id: "apt_1",
    startTime: new Date("2026-08-17T04:00:00Z"), // 9:00 AM local
    endTime: new Date("2026-08-17T04:30:00Z"), //  9:30 AM local
    status: "SCHEDULED",
    client: { firstName: "Jennifer", lastName: "Smith", isWalkIn: false },
    series: null,
    services: [
      {
        duration: 30,
        staff: { id: "stf_1", firstName: "Emma", lastName: "Wilson" },
        service: { name: "Beard Trim" },
      },
    ],
    ...over,
  } as unknown as AppointmentListItem;
}

interface BaseProps {
  staff: Array<{ id: string; firstName: string; lastName: string; closed?: boolean }>;
  date: Date;
  span: "day";
  businessHoursStart: string;
  businessHoursEnd: string;
  timezone: string;
  onSelectAppointment: Mock<(id: string) => void>;
}

// Fresh props (with a NEW onSelectAppointment spy) per test, so one test never reads call history
// left by another — no manual mockClear() needed.
const makeBaseProps = (): BaseProps => ({
  staff: [{ id: "stf_1", firstName: "Emma", lastName: "Wilson" }],
  date: DAY,
  span: "day" as const,
  businessHoursStart: "09:00",
  businessHoursEnd: "19:00",
  timezone: TZ,
  onSelectAppointment: vi.fn<(id: string) => void>(),
});
let baseProps = makeBaseProps();

describe("StaffLaneGrid", () => {
  beforeEach(() => {
    // Freeze the clock at 11:00 local on the fixture day. The grid reads the real clock to draw the
    // "now" line, and only when "now" falls inside business hours — so without this, which branches
    // run (and the coverage numbers) depended on the time of day the suite happened to run.
    // Only Date is faked; RTL/fireEvent timers stay real.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-17T06:00:00Z"));
    baseProps = makeBaseProps();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("draws the 'now' line in today's column during business hours", () => {
    const { container } = render(<StaffLaneGrid {...baseProps} appointments={[makeAppt()]} />);
    expect(container.querySelector('[class~="bg-primary/70"]')).not.toBeNull();
  });

  it("shows the empty-state card when there are no appointments", () => {
    render(<StaffLaneGrid {...baseProps} appointments={[]} onEmptyBook={vi.fn()} onEmptyToday={vi.fn()} />);
    expect(screen.getByText("No appointments this day")).toBeInTheDocument();
  });

  it("shows a message when there are no providers", () => {
    render(<StaffLaneGrid {...baseProps} staff={[]} appointments={[]} />);
    expect(screen.getByText(/No service providers to show lanes for/i)).toBeInTheDocument();
  });

  it("renders an appointment block with the client name, time range and service", () => {
    render(<StaffLaneGrid {...baseProps} appointments={[makeAppt()]} />);
    expect(screen.getByText("Jennifer Smith")).toBeInTheDocument();
    // Block shows the compact range + the service name.
    expect(screen.getByText(/9–9:30 AM · Beard Trim/)).toBeInTheDocument();
  });

  it("calls onSelectAppointment when an appointment block is clicked", () => {
    render(<StaffLaneGrid {...baseProps} appointments={[makeAppt()]} />);
    fireEvent.click(screen.getByRole("button", { name: /Jennifer Smith/i }));
    expect(baseProps.onSelectAppointment).toHaveBeenCalledWith("apt_1");
  });

  it("shows a loading spinner while loading", () => {
    const { container } = render(<StaffLaneGrid {...baseProps} appointments={[]} loading />);
    expect(container.querySelector(".animate-spin")).not.toBeNull();
  });

  it("books the focused slot when Enter is pressed (keyboard)", () => {
    const onBookSlot = vi.fn();
    render(<StaffLaneGrid {...baseProps} appointments={[]} canCreate onBookSlot={onBookSlot} />);
    const grid = screen.getByLabelText(/Staff schedule/i);
    fireEvent.keyDown(grid, { key: "Enter" });
    expect(onBookSlot).toHaveBeenCalledTimes(1);
    // First column is the only provider; slot 0 = 09:00 on 2026-08-17 in the salon tz (+05:00).
    expect(onBookSlot.mock.calls[0][0]).toBe("stf_1");
    expect(onBookSlot.mock.calls[0][1]).toBe("2026-08-17T09:00:00+05:00");
  });

  it("renders one lane per day in the week span (dayKeys × staff)", () => {
    // Week span builds a Sun–Sat column set; with a single provider that's 7 lanes, and the
    // appointment still shows in its own day's lane.
    const { container } = render(
      <StaffLaneGrid {...baseProps} span="week" appointments={[makeAppt()]} />
    );
    expect(container.querySelectorAll("[data-lane]")).toHaveLength(7);
    expect(screen.getByText("Jennifer Smith")).toBeInTheDocument();
  });

  it("clusters overlapping appointments in one lane behind a '+N more' pill", () => {
    // Overlaps in a single provider lane (only possible via cancelled/no-show rows in real data) are
    // collapsed to one visible block (earliest active) plus a "+N more" pill that reveals the rest.
    // The grid only reads firstName/lastName/isWalkIn from a client — cast a partial one for the fixture.
    const client = (firstName: string, lastName: string): AppointmentListItem["client"] =>
      ({ firstName, lastName, isWalkIn: false }) as AppointmentListItem["client"];
    const a = makeAppt({ id: "apt_a", client: client("Alice", "A") });
    const b = makeAppt({
      id: "apt_b",
      client: client("Bob", "B"),
      startTime: new Date("2026-08-17T04:15:00Z"), // 9:15 AM local — overlaps a's 9:00–9:30
      endTime: new Date("2026-08-17T04:45:00Z"),
    });
    render(<StaffLaneGrid {...baseProps} appointments={[a, b]} />);

    // The earliest shows as the block; the overlapping one hides behind the pill (not yet in the DOM).
    expect(screen.getByText("Alice A")).toBeInTheDocument();
    expect(screen.queryByText("Bob B")).toBeNull();
    const morePill = screen.getByRole("button", { name: /1 more appointment/i });

    // Opening the pill reveals the clustered appointment (name sits in a "name · time · service" row).
    fireEvent.click(morePill);
    expect(screen.getByText(/Bob B/)).toBeInTheDocument();
    // The popover shows ONLY the hidden appointment, not the one already on the card — so the "+1"
    // count matches its contents (Alice stays a single element: the card, not duplicated below).
    expect(screen.getAllByText("Alice A")).toHaveLength(1);
  });

  it("still shows an in-hours appointment when the cluster's earliest segment is before opening", () => {
    // Two overlapping appointments in one lane: the EARLIER one (08:30–09:00) ends exactly at the
    // 09:00 open, so it's out of hours; the later one (08:45–09:15) runs into business hours. The
    // earliest is the natural "front" card — but dropping it must not drop the in-hours neighbour too.
    const client = (firstName: string, lastName: string): AppointmentListItem["client"] =>
      ({ firstName, lastName, isWalkIn: false }) as AppointmentListItem["client"];
    // The grid only reads duration/staff/service.name from a service row — cast a partial one.
    const svc = (name: string): AppointmentListItem["services"][number] =>
      ({
        duration: 30,
        staff: { id: "stf_1", firstName: "Emma", lastName: "Wilson" },
        service: { name },
      }) as unknown as AppointmentListItem["services"][number];
    const early = makeAppt({
      id: "apt_early",
      client: client("Early", "Bird"),
      startTime: new Date("2026-08-17T03:30:00Z"), // 08:30 local — ends at the 09:00 open
      endTime: new Date("2026-08-17T04:00:00Z"),
      services: [svc("Beard Trim")],
    });
    const inHours = makeAppt({
      id: "apt_in",
      client: client("In", "Hours"),
      startTime: new Date("2026-08-17T03:45:00Z"), // 08:45 local — runs 08:45–09:15, into hours
      endTime: new Date("2026-08-17T04:15:00Z"),
      services: [svc("Beard Trim")],
    });
    render(<StaffLaneGrid {...baseProps} appointments={[early, inHours]} />);
    expect(screen.getByText("In Hours")).toBeInTheDocument();
  });

  it("warns when an appointment's provider has no lane", () => {
    // makeAppt's service is with "stf_1"; render with a DIFFERENT provider list so it has no lane.
    render(
      <StaffLaneGrid
        {...baseProps}
        staff={[{ id: "stf_other", firstName: "Other", lastName: "Provider" }]}
        appointments={[makeAppt()]}
      />
    );
    expect(screen.getByText(/not shown/i)).toBeInTheDocument();
    expect(screen.queryByText("Jennifer Smith")).toBeNull(); // no lane, so the block isn't rendered
  });
});

// Drag-to-reschedule logic in jsdom. jsdom has no layout, so we stub the lane/block geometry the drag
// math reads (getBoundingClientRect) and pointer capture, then drive raw pointer events. (The full
// user flow is also covered end-to-end in e2e/lane-drag-reschedule.spec.ts.)
describe("StaffLaneGrid — drag to reschedule", () => {
  const domRect = (r: { left: number; right: number; top: number; bottom: number }): DOMRect =>
    ({
      x: r.left,
      y: r.top,
      width: r.right - r.left,
      height: r.bottom - r.top,
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
      toJSON: () => ({}),
    }) as DOMRect;

  // Two side-by-side lanes (stf_1 left, stf_2 right); the block sits at the top of stf_1 (its 9:00 start).
  const LANE1 = { left: 0, right: 100, top: 0, bottom: 1040 };
  const LANE2 = { left: 100, right: 200, top: 0, bottom: 1040 };
  const BLOCK = { left: 5, right: 95, top: 0, bottom: 52 };
  const twoStaff = [
    { id: "stf_1", firstName: "Emma", lastName: "Wilson" },
    { id: "stf_2", firstName: "Ben", lastName: "Ng" },
  ];

  beforeEach(() => {
    baseProps = makeBaseProps(); // fresh onSelectAppointment spy per drag test
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.hasAttribute("data-lane")) {
        return domRect(this.dataset.staffId === "stf_2" ? LANE2 : LANE1);
      }
      if (this.tagName === "BUTTON" && this.getAttribute("aria-label")?.startsWith("Jennifer")) {
        return domRect(BLOCK);
      }
      return domRect({ left: 0, right: 0, top: 0, bottom: 0 });
    });
    // Pointer-capture is stubbed once in vitest.setup.ts (jsdom lacks it).
  });
  afterEach(() => vi.restoreAllMocks());

  type OnReschedule = (apptId: string, staffId: string, startISO: string) => void;
  function renderDraggable(staff: LaneStaff[] = twoStaff): { onReschedule: Mock<OnReschedule>; block: HTMLElement } {
    const onReschedule = vi.fn<OnReschedule>();
    render(
      <StaffLaneGrid
        {...baseProps}
        staff={staff}
        appointments={[makeAppt()]}
        canDrag
        onReschedule={onReschedule}
      />
    );
    const block = screen.getByRole("button", { name: /Jennifer Smith/i });
    return { onReschedule, block };
  }

  it("reschedules to the dropped lane with the new provider and a snapped start", () => {
    const { onReschedule, block } = renderDraggable();
    fireEvent.pointerDown(block, { clientX: 50, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(block, { clientX: 150, clientY: 10, pointerId: 1 }); // into stf_2's lane
    fireEvent.pointerUp(block, { clientX: 150, clientY: 10, pointerId: 1 });

    expect(onReschedule).toHaveBeenCalledTimes(1);
    const [apptId, staffId, startISO] = onReschedule.mock.calls[0];
    expect(apptId).toBe("apt_1");
    expect(staffId).toBe("stf_2");
    expect(typeof startISO).toBe("string");
    // Dropped at the top of the lane → 09:00 on 2026-08-17 in the salon tz (+05:00).
    expect(startISO).toBe("2026-08-17T09:00:00+05:00");
  });

  it("won't drop a booking onto someone's day off", () => {
    const { onReschedule, block } = renderDraggable([twoStaff[0], { ...twoStaff[1], daysOff: [{ from: "2026-08-17", to: "2026-08-17", reason: "Holiday" }] }]);
    fireEvent.pointerDown(block, { clientX: 50, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(block, { clientX: 150, clientY: 10, pointerId: 1 }); // over stf_2's lane: a day off
    fireEvent.pointerUp(block, { clientX: 150, clientY: 10, pointerId: 1 });
    expect(onReschedule).not.toHaveBeenCalledWith("apt_1", "stf_2", expect.any(String));
  });

  it("does not reschedule when dropped back on the original slot", () => {
    const { onReschedule, block } = renderDraggable();
    fireEvent.pointerDown(block, { clientX: 50, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(block, { clientX: 50, clientY: 40, pointerId: 1 }); // moves (passes threshold)
    fireEvent.pointerMove(block, { clientX: 50, clientY: 10, pointerId: 1 }); // back to the origin
    fireEvent.pointerUp(block, { clientX: 50, clientY: 10, pointerId: 1 });
    expect(onReschedule).not.toHaveBeenCalled();
  });

  it("cleans up on pointer cancel without rescheduling", () => {
    const { onReschedule, block } = renderDraggable();
    fireEvent.pointerDown(block, { clientX: 50, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(block, { clientX: 150, clientY: 10, pointerId: 1 });
    fireEvent.pointerCancel(block, { clientX: 150, clientY: 10, pointerId: 1 });
    expect(onReschedule).not.toHaveBeenCalled();
  });

  it("swallows the click that follows a drag (drawer does not open)", () => {
    // A drag ends with a pointerup that also synthesizes a click. That click must be ignored so the
    // details drawer doesn't pop open on top of the just-rescheduled appointment.
    const { block } = renderDraggable();
    fireEvent.pointerDown(block, { clientX: 50, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(block, { clientX: 150, clientY: 10, pointerId: 1 }); // past the 4px threshold
    fireEvent.pointerUp(block, { clientX: 150, clientY: 10, pointerId: 1 });
    fireEvent.click(block); // the trailing click
    expect(baseProps.onSelectAppointment).not.toHaveBeenCalled();
  });

  it("does not eat the next click when a drag ends without a trailing click", async () => {
    // Releasing over a different lane can fire NO trailing click, so endDrag must clear the guard on a
    // macrotask — otherwise the flag stays armed and the user's NEXT real click is swallowed.
    const { block } = renderDraggable();
    fireEvent.pointerDown(block, { clientX: 50, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(block, { clientX: 150, clientY: 10, pointerId: 1 }); // past threshold → drag
    fireEvent.pointerUp(block, { clientX: 150, clientY: 10, pointerId: 1 }); // dropped on the other lane, no click
    await new Promise((r) => setTimeout(r, 0)); // let endDrag's macrotask reset run
    fireEvent.click(block); // a fresh, genuine click
    expect(baseProps.onSelectAppointment).toHaveBeenCalledWith("apt_1");
  });

  it("still opens the drawer on a tap that stays under the drag threshold", () => {
    // A press-and-release that never moves past the threshold is a click, not a drag — it must open
    // the drawer as usual. The tiny pointerMove exercises moveDrag's DRAG_THRESHOLD_PX check.
    const { onReschedule, block } = renderDraggable();
    fireEvent.pointerDown(block, { clientX: 50, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(block, { clientX: 52, clientY: 11, pointerId: 1 }); // ~2px: under the threshold
    fireEvent.pointerUp(block, { clientX: 51, clientY: 11, pointerId: 1 }); // <4px move
    fireEvent.click(block);
    expect(onReschedule).not.toHaveBeenCalled();
    expect(baseProps.onSelectAppointment).toHaveBeenCalledWith("apt_1");
  });

  it("labels a closed lane and won't book into it by double-click or keyboard", () => {
    const onBookSlot = vi.fn();
    const staff = [{ id: "stf_1", firstName: "Emma", lastName: "Wilson", closed: true }, { id: "stf_2", firstName: "Liam", lastName: "Brown" }];
    const { container } = render(<StaffLaneGrid {...baseProps} staff={staff} appointments={[makeAppt()]} canCreate onBookSlot={onBookSlot} />);
    expect(screen.getByText("Doesn't take bookings")).toBeTruthy();
    const [emmaLane, liamLane] = Array.from(container.querySelectorAll<HTMLElement>("[data-lane]"));
    expect(emmaLane.dataset.closed).toBe("");
    expect(liamLane.dataset.closed).toBeUndefined();
    fireEvent.doubleClick(emmaLane.children[emmaLane.children.length - 1]);
    expect(onBookSlot).not.toHaveBeenCalled();
    const grid = screen.getByLabelText(/^Staff schedule\./);
    fireEvent.keyDown(grid, { key: "Enter" }); // cursor starts on the first lane: Emma's, closed
    expect(onBookSlot).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("Emma Wilson"); // and says why Enter did nothing
    expect(screen.getByRole("status").textContent).toContain(", doesn't take bookings");
    fireEvent.keyDown(grid, { key: "ArrowRight" });
    fireEvent.keyDown(grid, { key: "Enter" });
    expect(onBookSlot).toHaveBeenCalledWith("stf_2", expect.any(String));
  });

  it("reached by Tab, opens each kind of lane note as the arrow keys move into its lane, and says the same out loud", async () => {
    const user = userEvent.setup();
    const staff = [
      { id: "stf_1", firstName: "Emma", lastName: "Wilson", closed: true },
      { id: "stf_2", firstName: "Liam", lastName: "Brown", daysOff: [{ from: "2026-08-17", to: "2026-08-17", reason: "Holiday", addedBy: "Sarah Johnson" }] },
      { id: "stf_3", firstName: "Zoe", lastName: "King" },
    ];
    render(<StaffLaneGrid {...baseProps} staff={staff} appointments={[]} staffYouManage={["stf_1"]} />);
    const grid = screen.getByLabelText(/^Staff schedule\./);
    await user.tab(); // real keyboard focus, not a click
    expect(document.activeElement).toBe(grid);
    const said = (): string => screen.getByRole("status").textContent ?? "";
    await user.keyboard("{ArrowDown}"); // the highlight starts in the first lane: Emma's, who doesn't take bookings
    expect((await screen.findAllByText(/Emma doesn't take bookings\./)).length).toBeGreaterThan(0); // seen...
    expect(screen.getAllByText(/turn on "Takes bookings"/).length).toBeGreaterThan(0);
    expect(said()).toContain(`Emma Wilson`); // ...and heard
    expect(said()).toContain(`, doesn't take bookings. To allow bookings again, open Emma's profile under Staff and turn on "Takes bookings".`);
    await user.keyboard("{ArrowRight}"); // into Liam's day off
    expect((await screen.findAllByText(/Liam is off this day \(Holiday\), so they can't be booked/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Time off added by Sarah Johnson.").length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.queryByText(/Emma doesn't take bookings\./)).toBeNull()); // the other lane's note closed
    expect(said()).toContain("Liam Brown");
    expect(said()).toContain(", day off (Holiday)");
    await user.keyboard("{Escape}"); // Escape closes it
    await waitFor(() => expect(screen.queryByText(/Liam is off this day/)).toBeNull());
    await user.keyboard("{ArrowRight}"); // a lane with no note: nothing more is said
    expect(said()).toContain("Zoe King");
    expect(said()).not.toContain("day off");
    expect(said()).not.toContain("doesn't take bookings");
  });

  it("opens no lane note on a click, only for the keyboard, and closes it on leaving the calendar", async () => {
    const staff = [{ id: "stf_1", firstName: "Emma", lastName: "Wilson", closed: true }, { id: "stf_2", firstName: "Liam", lastName: "Brown" }];
    render(<><StaffLaneGrid {...baseProps} staff={staff} appointments={[]} staffYouManage={["stf_1"]} /><button>After the calendar</button></>);
    const grid = screen.getByLabelText(/^Staff schedule\./);
    await userEvent.click(grid); // a click doesn't open it
    expect(screen.queryAllByText(/Emma doesn't take bookings\./)).toHaveLength(0);
    await userEvent.keyboard("{ArrowDown}");
    expect((await screen.findAllByText(/Emma doesn't take bookings\./)).length).toBeGreaterThan(0);
    await userEvent.tab(); // and leaving the calendar closes it
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "After the calendar" }));
    await waitFor(() => expect(screen.queryAllByText(/Emma doesn't take bookings\./)).toHaveLength(0));
  });
});

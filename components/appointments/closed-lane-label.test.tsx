// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ClosedLaneLabel, DayOffLaneLabel } from "./closed-lane-label";

describe("ClosedLaneLabel", () => {
  it("explains in full when pointed at, with how to turn bookings back on only for someone who can manage staff", async () => {
    const { unmount } = render(<ClosedLaneLabel firstName="Emma" canManageStaff />);
    fireEvent.focus(screen.getByText("Doesn't take bookings").parentElement as HTMLElement);
    expect((await screen.findAllByText(/Emma doesn't take bookings\./)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/switch on "Takes bookings"/).length).toBeGreaterThan(0);
    unmount();
    render(<ClosedLaneLabel firstName="Emma" canManageStaff={false} />);
    fireEvent.focus(screen.getByText("Doesn't take bookings").parentElement as HTMLElement);
    expect((await screen.findAllByText(/Emma doesn't take bookings/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/"Takes bookings"/)).toBeNull();
  });
});

describe("DayOffLaneLabel", () => {
  it("says the person is off, with the reason when there is one", async () => {
    render(<DayOffLaneLabel firstName="Emma" off={{ from: "2026-12-24", to: "2026-12-26", reason: "Holiday", addedBy: "Sarah Johnson" }} />);
    fireEvent.focus(screen.getByText("Off · Holiday").parentElement as HTMLElement);
    expect((await screen.findAllByText(/Emma is off this day \(Holiday\), so can't be booked/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Added by Sarah Johnson.").length).toBeGreaterThan(0);
  });
});

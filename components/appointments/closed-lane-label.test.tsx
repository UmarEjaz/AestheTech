// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ClosedLaneLabel, DayOffLaneLabel } from "./closed-lane-label";

describe("ClosedLaneLabel", () => {
  it("explains in full when pointed at, with how to turn bookings back on only for someone who can manage staff", async () => {
    const { unmount } = render(<ClosedLaneLabel firstName="Emma" canManageStaff />);
    fireEvent.focus(screen.getByText("Doesn't take bookings").parentElement as HTMLElement);
    expect((await screen.findAllByText(/Emma doesn't take bookings\./)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/turn on "Takes bookings"/).length).toBeGreaterThan(0);
    unmount();
    render(<ClosedLaneLabel firstName="Emma" canManageStaff={false} />);
    fireEvent.focus(screen.getByText("Doesn't take bookings").parentElement as HTMLElement);
    expect((await screen.findAllByText(/Emma doesn't take bookings/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/"Takes bookings"/)).toBeNull();
  });
});

describe("a lane note opened by the calendar's keyboard highlight", () => {
  it("closes with Escape and stays closed until the highlight moves to another lane", async () => {
    const { rerender } = render(<ClosedLaneLabel firstName="Emma" canManageStaff open />);
    expect((await screen.findAllByText(/Emma doesn't take bookings\./)).length).toBeGreaterThan(0);
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    rerender(<ClosedLaneLabel firstName="Emma" canManageStaff open />); // still in this lane: stays closed
    expect(screen.queryByRole("tooltip")).toBeNull();
    rerender(<ClosedLaneLabel firstName="Emma" canManageStaff open={false} />); // the highlight left...
    rerender(<ClosedLaneLabel firstName="Emma" canManageStaff open />); // ...and came back
    expect((await screen.findAllByText(/Emma doesn't take bookings\./)).length).toBeGreaterThan(0);
  });

  it("stays open for the keyboard when the pointer passes over the note and leaves", async () => {
    render(<ClosedLaneLabel firstName="Emma" canManageStaff open />);
    expect((await screen.findAllByText(/Emma doesn't take bookings\./)).length).toBeGreaterThan(0);
    const note = screen.getByText("Doesn't take bookings");
    fireEvent.pointerMove(note, { pointerType: "mouse" });
    fireEvent.pointerLeave(note, { pointerType: "mouse" });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByRole("tooltip")).toBeTruthy();
  });
});

describe("DayOffLaneLabel", () => {
  it("says the person is off, with the reason when there is one", async () => {
    render(<DayOffLaneLabel firstName="Emma" off={{ from: "2026-12-24", to: "2026-12-26", reason: "Holiday", addedBy: "Sarah Johnson" }} />);
    fireEvent.focus(screen.getByText("Off · Holiday").parentElement as HTMLElement);
    expect((await screen.findAllByText(/Emma is off this day \(Holiday\), so they can't be booked/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Time off added by Sarah Johnson.").length).toBeGreaterThan(0);
  });
});

// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const mockAdd = vi.fn();
const mockRemove = vi.fn();
const mockGet = vi.fn();
const mockToast = { success: vi.fn(), error: vi.fn() };
const failing = vi.hoisted(() => ({ salonId: "" })); // a branch whose bookings fail to load
vi.mock("@/lib/actions/time-off", () => ({ addTimeOff: (...a: unknown[]) => mockAdd(...a), removeTimeOff: (...a: unknown[]) => mockRemove(...a), getTimeOff: (...a: unknown[]) => mockGet(...a) }));
const mockRefusal = vi.fn(async (..._a: unknown[]) => ({ success: true, data: null as string | null }));
vi.mock("@/lib/actions/user", () => ({ getEveryBranchRefusal: (...a: unknown[]) => mockRefusal(...a) }));
vi.mock("sonner", () => ({ toast: { success: (...a: unknown[]) => mockToast.success(...a), error: (...a: unknown[]) => mockToast.error(...a) } }));
// Emma works at two branches: time off counts at both, so both are checked for bookings on those days
const branch = (salonId: string, name: string, isCurrent: boolean): object => ({ salonId, name, isMain: isCurrent, isCurrent, membership: { roleId: "r", roleName: "Staff", isServiceProvider: true }, canEdit: true, bookingOnly: false, roles: [] });
vi.mock("@/lib/actions/staff-transfer", () => ({ getStaffBranches: vi.fn(async () => ({ success: true, data: [branch("north", "North", false), branch("main", "Main", true)] })) }));
vi.mock("./upcoming-bookings-list", () => ({
  UpcomingBookingsList: ({ salonId, within, onStatus }: { salonId: string; within: { from: string; to: string }; onStatus: (s: object | null) => void }) => {
    queueMicrotask(() => onStatus(salonId === failing.salonId ? null : { left: 1, canReassign: salonId === "main" })); // null: couldn't load
    return <p>bookings at {salonId} {within.from} to {within.to}</p>;
  },
}));

import { StaffTimeOffCard } from "./staff-time-off-card";
import { TwoWayToggle } from "@/components/ui/two-way-toggle";

const props = { staffId: "emma", personName: "Emma", canAdd: true, canRemove: true, timezone: "UTC" };

beforeEach((): void => {
  failing.salonId = "";
  vi.clearAllMocks();
  // "Today" (9 Dec 2026, in the evening) is worked out when the box opens: only the date is pinned
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-09T20:00:00Z"));
});
afterEach((): void => {
  vi.useRealTimers();
});

describe("StaffTimeOffCard", () => {
  it("shows more time off when there's more than one page, going on after the last one loaded, never showing one twice", async () => {
    const item = (id: string, from: string): object => ({ id, from, to: from, reason: null, addedBy: null, addedAt: "2026-12-01T09:00:00.000Z" });
    mockGet.mockResolvedValue({ success: true, data: { items: [item("t2", "2027-02-01"), item("t3", "2027-03-01")], hasMore: false } });
    render(<StaffTimeOffCard {...props} items={[item("t1", "2027-01-01")] as never} hasMore />);
    fireEvent.click(screen.getByRole("button", { name: /Show more time off/ }));
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(3));
    expect(mockGet).toHaveBeenCalledWith("emma", { from: "2027-01-01", id: "t1" });
    expect(screen.queryByRole("button", { name: /Show more time off/ })).toBeNull(); // nothing more to load
  });

  it("keeps the list in date order when more is loaded after one was added further out, and goes on after the last one loaded", async () => {
    const item = (id: string, from: string): object => ({ id, from, to: from, reason: null, addedBy: null, addedAt: "2026-12-01T09:00:00.000Z" });
    mockGet.mockResolvedValue({ success: true, data: { items: [item("t2", "2027-02-01")], hasMore: false } });
    mockAdd.mockResolvedValue({ success: true, data: item("t9", "2027-12-01") });
    // January was loaded; December is added here (it's further out than the next page)
    render(<StaffTimeOffCard {...props} items={[item("t1", "2027-01-01")] as never} hasMore />);
    fireEvent.click(screen.getByRole("button", { name: "Add time off" }));
    fireEvent.change(await screen.findByLabelText("Day off"), { target: { value: "2027-12-01" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Add time off" }).at(-1)!);
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: /Show more time off/ }));
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(3));
    expect(mockGet).toHaveBeenCalledWith("emma", { from: "2027-01-01", id: "t1" }); // after January, not after the one just added
    expect(screen.getAllByRole("listitem").map((li) => li.textContent?.match(/\w{3} \d+ \w{3}/)?.[0])).toEqual(["Fri 1 Jan", "Mon 1 Feb", "Wed 1 Dec"]);
  });

  it("doesn't say there's none coming up when every shown one was removed but more are still to load", async () => {
    mockRemove.mockResolvedValue({ success: true, data: undefined });
    const item = { id: "t1", from: "2026-12-25", to: "2026-12-25", reason: null, addedBy: null, addedAt: "2026-12-09T10:00:00Z" };
    render(<StaffTimeOffCard {...props} items={[item]} hasMore />);
    fireEvent.click(screen.getByRole("button", { name: "Remove time off on Fri 25 Dec 2026" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("listitem")).toBeNull());
    expect(screen.queryByText("No time off coming up.")).toBeNull();
    expect(screen.getByRole("button", { name: /Show more time off/ })).toBeTruthy();
  });

  it("gives no count when one branch's bookings couldn't be loaded: it would leave that branch's out", async () => {
    failing.salonId = "north";
    render(<StaffTimeOffCard {...props} items={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Add time off" }));
    fireEvent.change(await screen.findByLabelText("Day off"), { target: { value: "2026-12-24" } });
    expect(await screen.findByText("bookings at main 2026-12-24 to 2026-12-24")).toBeTruthy();
    // Every branch has reported once Main's count shows (only shown then): North's failed, so no total is given
    expect(await screen.findByText(/: 1 upcoming booking/)).toBeTruthy();
    expect(screen.queryByText(/already has/)).toBeNull();
  });

  it("adds time off, listing bookings already on those days, and shows it straight away", async () => {
    mockAdd.mockResolvedValue({ success: true, data: { id: "t1", from: "2026-12-24", to: "2026-12-26", reason: "Holiday", addedBy: "Sarah Johnson", addedAt: "2026-12-09T10:00:00Z" } });
    render(<StaffTimeOffCard {...props} items={[]} />);
    expect(screen.getByText("No time off coming up.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add time off" }));
    fireEvent.click(await screen.findByRole("radio", { name: "Multiple days" }));
    fireEvent.change(screen.getByLabelText("First day off"), { target: { value: "2026-12-24" } });
    fireEvent.change(screen.getByLabelText("Last day off"), { target: { value: "2026-12-26" } });
    fireEvent.change(screen.getByLabelText("Reason (optional)"), { target: { value: "Holiday" } });
    expect(await screen.findByText("bookings at main 2026-12-24 to 2026-12-26")).toBeTruthy();
    expect(screen.getByText("bookings at north 2026-12-24 to 2026-12-26")).toBeTruthy();
    // Counted across both branches; this branch first, and North says to switch there
    expect(await screen.findByText(/Emma already has 2 bookings on these days. They stay with Emma unless you reassign them./)).toBeTruthy();
    expect(screen.getAllByRole("region").map((r) => r.getAttribute("aria-label"))).toEqual(["Bookings at Main", "Bookings at North"]);
    expect(screen.getByText(/To reassign this booking, switch to North\./)).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Add time off" }).at(-1)!);
    await waitFor(() => expect(mockAdd).toHaveBeenCalledWith({ staffId: "emma", from: "2026-12-24", to: "2026-12-26", reason: "Holiday" }));
    expect(mockToast.success).toHaveBeenCalledWith("Time off added for Emma: Thu 24 Dec – Sat 26 Dec.");
    expect(await screen.findByText("Thu 24 Dec – Sat 26 Dec 2026")).toBeTruthy();
    expect(screen.getByText("· Holiday")).toBeTruthy();
    expect(screen.getByText("· Added by Sarah Johnson on 9 Dec 2026")).toBeTruthy();
  });

  it("asks for just one date by default, moves the last day along in Multiple days, and shows a refusal", async () => {
    mockAdd.mockResolvedValue({ success: false, error: "Emma already has time off then (Fri 25 Dec 2026)." });
    render(<StaffTimeOffCard {...props} items={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Add time off" }));
    expect((await screen.findByRole("radio", { name: "Single day" })).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByLabelText("Last day off")).toBeNull();
    fireEvent.change(screen.getByLabelText("Day off"), { target: { value: "2026-12-25" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Add time off" }).at(-1)!);
    await waitFor(() => expect(mockAdd).toHaveBeenCalledWith({ staffId: "emma", from: "2026-12-25", to: "2026-12-25", reason: undefined }));
    expect(mockToast.error).toHaveBeenCalledWith("Emma already has time off then (Fri 25 Dec 2026).");
    fireEvent.click(screen.getByRole("radio", { name: "Multiple days" }));
    fireEvent.change(screen.getByLabelText("First day off"), { target: { value: "2026-12-28" } });
    expect((screen.getByLabelText("Last day off") as HTMLInputElement).value).toBe("2026-12-28");
    // A greyed-out Add says why
    fireEvent.change(screen.getByLabelText("First day off"), { target: { value: "2026-12-01" } });
    expect(screen.getByText("Pick today or a later day.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("First day off"), { target: { value: "2026-12-29" } });
    fireEvent.change(screen.getByLabelText("Last day off"), { target: { value: "2026-12-28" } });
    expect(screen.getByText("The last day off can't be before the first.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Last day off"), { target: { value: "" } });
    expect(screen.getByText("Pick the days off.")).toBeTruthy();
  });

  it("for someone you aren't above at every branch, explains why instead of showing the form", async () => {
    mockRefusal.mockResolvedValueOnce({ success: true, data: "Emma also works at North, where you either don't have a role or your role isn't higher than Emma's. Only someone with a higher role than Emma at every branch Emma works at can make this change." });
    render(<StaffTimeOffCard {...props} items={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Add time off" }));
    expect(await screen.findByText(/Emma also works at North, where you either don't have a role or your role isn't higher than/)).toBeTruthy();
    expect(mockRefusal).toHaveBeenCalledWith("emma");
    expect(screen.queryByLabelText("Day off")).toBeNull();
    expect(screen.queryAllByRole("button", { name: "Add time off" })).toHaveLength(0); // no way to save
    expect(screen.getAllByRole("button", { name: "Close" })).toHaveLength(2); // the corner X, and Close in place of Cancel
  });

  it("removes time off after asking, and hides Add and Remove from those not allowed", async () => {
    mockRemove.mockResolvedValue({ success: true, data: undefined });
    const item = { id: "t1", from: "2026-12-25", to: "2026-12-25", reason: null, addedBy: "Sarah Johnson", addedAt: "2026-12-09T10:00:00Z" };
    const { unmount } = render(<StaffTimeOffCard {...props} items={[item]} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove time off on Fri 25 Dec 2026" }));
    // Asks first; keeping it changes nothing
    expect(await screen.findByText("Remove Emma's time off on Fri 25 Dec 2026?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    expect(mockRemove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove time off on Fri 25 Dec 2026" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(mockRemove).toHaveBeenCalledWith("t1"));
    expect(mockToast.success).toHaveBeenCalledWith("Emma's time off on Fri 25 Dec 2026 removed. Emma can be booked then again.");
    expect(await screen.findByText("No time off coming up.")).toBeTruthy();
    unmount();
    render(<StaffTimeOffCard {...props} items={[item]} canAdd={false} canRemove={false} />);
    expect(screen.queryByRole("button", { name: /Add time off|Remove time off/ })).toBeNull();
  });

  it("shows the fresh list when the profile is refreshed with someone else's change", () => {
    const item = { id: "t1", from: "2026-12-25", to: "2026-12-25", reason: null, addedBy: null, addedAt: "2026-12-09T10:00:00Z" };
    const { rerender } = render(<StaffTimeOffCard {...props} items={[]} />);
    rerender(<StaffTimeOffCard {...props} items={[item]} />);
    expect(screen.getByText("Fri 25 Dec 2026")).toBeTruthy();
    rerender(<StaffTimeOffCard {...props} items={[]} />);
    expect(screen.queryByText("Fri 25 Dec 2026")).toBeNull();
  });

  it("says so when the connection drops while removing, and keeps the time off listed", async () => {
    mockRemove.mockRejectedValue(new TypeError("Failed to fetch"));
    const item = { id: "t1", from: "2026-12-25", to: "2026-12-25", reason: null, addedBy: null, addedAt: "2026-12-09T10:00:00Z" };
    render(<StaffTimeOffCard {...props} items={[item]} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove time off on Fri 25 Dec 2026" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("Couldn't reach the server. Check the connection and try again."));
    expect(screen.getByText("Fri 25 Dec 2026")).toBeTruthy();
  });
});

// ---- The Single day / Multiple days switch (components/ui/two-way-toggle) ----
describe("TwoWayToggle", () => {
  it("is one Tab stop, flips on a click or the arrow keys, and moves focus with the choice", () => {
    const onChange = vi.fn();
    const { rerender } = render(<TwoWayToggle label="How long" left={{ label: "Single day" }} right={{ label: "Multiple days" }} value="left" onChange={onChange} />);
    const single = screen.getByRole("radio", { name: "Single day" });
    const multiple = screen.getByRole("radio", { name: "Multiple days" });
    expect(single.tabIndex).toBe(0);
    expect(multiple.tabIndex).toBe(-1);
    fireEvent.click(multiple);
    expect(onChange).toHaveBeenLastCalledWith("right");
    fireEvent.keyDown(single, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("right");
    expect(document.activeElement).toBe(multiple);
    rerender(<TwoWayToggle label="How long" left={{ label: "Single day" }} right={{ label: "Multiple days" }} value="right" onChange={onChange} />);
    expect(multiple.getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(multiple, { key: "ArrowUp" });
    expect(onChange).toHaveBeenLastCalledWith("left");
    // Every arrow moves to the other choice, wrapping round: Right from the last one goes back to the first
    fireEvent.keyDown(multiple, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("left");
    expect(document.activeElement).toBe(single);
  });
});

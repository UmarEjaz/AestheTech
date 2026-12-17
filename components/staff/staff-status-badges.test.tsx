// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const mockSave = vi.fn();
const mockToggle = vi.fn();
const mockUpcoming = vi.fn();
const mockToast = { success: vi.fn(), error: vi.fn() };
const mockBranches = vi.fn();
vi.mock("@/lib/actions/staff-transfer", () => ({ saveStaffBranch: (...a: unknown[]) => mockSave(...a), getStaffBranches: (...a: unknown[]) => mockBranches(...a) }));
const mockRefusal = vi.fn(async (..._a: unknown[]) => ({ success: true, data: null as string | null }));
vi.mock("@/lib/actions/user", () => ({ toggleUserActive: (...a: unknown[]) => mockToggle(...a), getEveryBranchRefusal: (...a: unknown[]) => mockRefusal(...a) }));
vi.mock("@/lib/actions/staff-bookings", () => ({ getUpcomingBookings: (...a: unknown[]) => mockUpcoming(...a), reassignBooking: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: (...a: unknown[]) => mockToast.success(...a), error: (...a: unknown[]) => mockToast.error(...a) } }));

import { StaffBookingsBadge } from "./staff-bookings-badge";
import { StaffActiveBadge } from "./staff-active-badge";
import type { StaffBranchRow } from "@/lib/actions/staff-transfer";

const row = (isServiceProvider: boolean, canEdit = true): StaffBranchRow => ({
  salonId: "south", name: "South", isMain: false, isCurrent: true, membership: { roleId: "r_staff", roleName: "Staff", isServiceProvider }, canEdit, bookingOnly: false, roles: [],
});
const booking = { id: "a1", startTime: "2027-01-05T10:00:00.000Z", clientName: "Maria Garcia", services: ["Haircut"], busyIds: [], offIds: [] };

beforeAll((): void => {
  Element.prototype.hasPointerCapture = (): boolean => false;
  Element.prototype.releasePointerCapture = (): void => {};
  Element.prototype.scrollIntoView = (): void => {};
});
beforeEach((): void => {
  vi.clearAllMocks();
  mockSave.mockResolvedValue({ success: true, data: { id: "x" } });
  mockUpcoming.mockResolvedValue({ success: true, data: { total: 1, hasMore: false, items: [booking], reassignTo: null, timezone: "UTC" } });
  mockBranches.mockResolvedValue({ success: true, data: [row(true)] });
});

function pick(trigger: string, option: string): void {
  fireEvent.pointerDown(screen.getByRole("combobox", { name: trigger }), { button: 0, ctrlKey: false, pointerType: "mouse" });
  fireEvent.click(screen.getByRole("option", { name: option }));
}

describe("StaffBookingsBadge", () => {
  it("turns bookings on straight away, and says so", async () => {
    render(<StaffBookingsBadge userId="sara" personName="Sara" row={row(false)} timezone="UTC" />);
    pick("Bookings at South", "Takes bookings");
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ userId: "sara", salonId: "south", isServiceProvider: true, editOnly: true })); // never brings back a place removed meanwhile
    expect(mockToast.success).toHaveBeenCalledWith("Clients can now book Sara at South.");
  });

  it("asks before turning bookings off, listing the bookings Sara keeps", async () => {
    render(<StaffBookingsBadge userId="sara" personName="Sara" row={row(true)} timezone="UTC" />);
    pick("Bookings at South", "Doesn't take bookings");
    expect(await screen.findByText("Stop new bookings for Sara at South?")).toBeTruthy();
    expect(screen.getByRole("alertdialog").className).toContain("max-h-[90vh]"); // never taller than the screen: it scrolls
    expect(await screen.findByText("Maria Garcia · Haircut")).toBeTruthy();
    expect(mockSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Stop new bookings" }));
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ userId: "sara", salonId: "south", isServiceProvider: false, editOnly: true }));
    expect(mockToast.success).toHaveBeenCalledWith("Clients can no longer book Sara at South.");
  });

  it("is a plain badge for someone who can't change it", () => {
    render(<StaffBookingsBadge userId="sara" personName="Sara" row={row(false, false)} timezone="UTC" />);
    expect(screen.getByText("Doesn't take bookings")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
  });
});

describe("StaffActiveBadge", () => {
  const props = { userId: "sara", personName: "Sara", fullName: "Sara Khan", timezone: "UTC" };

  it("asks before deactivating, says what it means, lists their bookings, then does it", async () => {
    mockToggle.mockResolvedValue({ success: true, data: { isActive: false } });
    render(<StaffActiveBadge {...props} isActive canChange />);
    pick("Account status", "Inactive");
    expect(await screen.findByText(/Sara won't be able to sign in, and clients won't be able to book Sara at any branch/)).toBeTruthy();
    expect(await screen.findByText("Maria Garcia · Haircut")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Deactivate" }));
    await waitFor(() => expect(mockToggle).toHaveBeenCalledWith("sara", false));
    expect(mockToast.success).toHaveBeenCalledWith("Sara Khan is now inactive and can no longer sign in.");
  });

  it("for someone you aren't above at every branch, explains why instead of offering to deactivate", async () => {
    mockRefusal.mockResolvedValueOnce({ success: true, data: "Sara also works at North, where you either don't have a role or your role isn't higher than Sara's. Only someone with a higher role than Sara at every branch Sara works at can make this change." });
    render(<StaffActiveBadge {...props} isActive canChange />);
    pick("Account status", "Inactive");
    expect(await screen.findByText(/Sara also works at North, where you either don't have a role or your role isn't higher than/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Deactivate" })).toBeNull();
    expect(screen.queryByText("Maria Garcia · Haircut")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(mockToggle).not.toHaveBeenCalled();
  });

  it("lists their bookings at every branch they work at, grouped by branch, and leaves out branches with none", async () => {
    const north: StaffBranchRow = { ...row(true), salonId: "north", name: "North", isCurrent: false };
    const east: StaffBranchRow = { ...row(true), salonId: "east", name: "East", isCurrent: false };
    const away: StaffBranchRow = { ...row(true), salonId: "west", name: "West", isCurrent: false, membership: null };
    mockBranches.mockResolvedValue({ success: true, data: [north, away, east, row(true)] });
    mockUpcoming.mockImplementation(async ({ salonId }: { salonId: string }) => ({
      success: true,
      data: salonId === "east"
        ? { total: 0, hasMore: false, items: [], reassignTo: null, timezone: "UTC" }
        : { total: 1, hasMore: false, items: [{ ...booking, id: `b-${salonId}`, clientName: salonId === "north" ? "Lily Chen" : "Maria Garcia" }], reassignTo: salonId === "south" ? [] : null, timezone: salonId === "north" ? "Asia/Karachi" : "UTC" },
    }));
    render(<StaffActiveBadge {...props} isActive canChange />);
    pick("Account status", "Inactive");
    // This branch first; another branch says to switch there; East (none) and West (doesn't work there) are left out
    const shown = (): (string | null)[] => screen.getAllByRole("region", { name: /^Bookings at / }).filter((s) => !s.className.includes("hidden")).map((s) => s.getAttribute("aria-label"));
    await waitFor(() => expect(shown()).toEqual(["Bookings at South", "Bookings at North"]));
    expect(screen.getByText(/1 upcoming booking\. To reassign this booking, switch to North\./)).toBeTruthy();
    expect(mockUpcoming.mock.calls.map((c) => c[0].salonId).sort()).toEqual(["east", "north", "south"]);
    // North's booking shows in North's own timezone (10:00 UTC is 3:00 PM in Karachi)
    expect(screen.getByText("Tue 5 Jan 2027, 3:00 PM")).toBeTruthy();
  });

  it("says when they have no upcoming bookings anywhere", async () => {
    mockUpcoming.mockResolvedValue({ success: true, data: { total: 0, hasMore: false, items: [], reassignTo: null, timezone: "UTC" } });
    render(<StaffActiveBadge {...props} isActive canChange />);
    pick("Account status", "Inactive");
    expect(await screen.findByText("Sara has no upcoming bookings at any branch.")).toBeTruthy();
  });

  it("reactivates straight away, shows refusals, and is a plain badge when you can't change it", async () => {
    mockToggle.mockResolvedValueOnce({ success: false, error: "You can only make this change for someone with a lower role than yours." });
    const { unmount } = render(<StaffActiveBadge {...props} isActive={false} canChange />);
    pick("Account status", "Active");
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("You can only make this change for someone with a lower role than yours."));
    expect(mockToggle).toHaveBeenCalledWith("sara", true);
    unmount();
    render(<StaffActiveBadge {...props} isActive canChange={false} />);
    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
  });
});

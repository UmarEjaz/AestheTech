// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const mockSetWeek = vi.fn();
const mockRefresh = vi.fn();
const mockToast = { success: vi.fn(), error: vi.fn() };
vi.mock("@/lib/actions/schedule", () => ({ setWeekSchedule: (...a: unknown[]) => mockSetWeek(...a) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mockRefresh }) }));
vi.mock("sonner", () => ({ toast: { success: (...a: unknown[]) => mockToast.success(...a), error: (...a: unknown[]) => mockToast.error(...a) } }));

import { StaffScheduleCard } from "./staff-schedule-card";

const monday = { id: "s1", dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR" as const, isAvailable: true };

beforeEach((): void => {
  vi.clearAllMocks();
});

describe("StaffScheduleCard", () => {
  it("edits the whole week right on the profile, saving only to the branch it was opened at, then refreshes it", async () => {
    mockSetWeek.mockResolvedValue({ success: true, data: [] });
    render(<StaffScheduleCard staffId="emma" fullName="Emma Wilson" shifts={[monday]} canEdit salonId="north" />);
    expect(screen.getByText("Monday")).toBeTruthy();
    expect(screen.getByText("9:00 AM – 5:00 PM")).toBeTruthy(); // the same clock style as the Schedules page
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(await screen.findByText(/Set Emma Wilson's entire week at once/)).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Enable Tuesday" }));
    fireEvent.change(screen.getByLabelText("Tuesday shift 1 end"), { target: { value: "13:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Week Schedule" }));
    await waitFor(() =>
      expect(mockSetWeek).toHaveBeenCalledWith({
        staffId: "emma",
        schedules: [
          { dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true },
          { dayOfWeek: 2, startTime: "09:00", endTime: "13:00", shiftType: "REGULAR", isAvailable: true },
        ],
        was: [{ dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true }], // the week it opened with: changed since, nothing is saved
      }, "north")
    );
    expect(mockToast.success).toHaveBeenCalledWith("Emma Wilson's working hours saved.");
    expect(mockRefresh).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText(/entire week at once/)).toBeNull());
  });

  it("compares with the week it opened with, even when the page refreshes while it's open", async () => {
    mockSetWeek.mockResolvedValue({ success: true, data: [] });
    const { rerender } = render(<StaffScheduleCard staffId="emma" fullName="Emma Wilson" shifts={[monday]} canEdit salonId="north" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByText(/Set Emma Wilson's entire week at once/);
    // Someone else shortened Monday; the page refreshes, but this editor still shows (and edits) the week it opened with
    rerender(<StaffScheduleCard staffId="emma" fullName="Emma Wilson" shifts={[{ ...monday, endTime: "13:00" }]} canEdit salonId="north" />);
    fireEvent.click(screen.getByRole("button", { name: "Save Week Schedule" }));
    await waitFor(() => expect(mockSetWeek).toHaveBeenCalled());
    expect(mockSetWeek.mock.calls[0][0].was).toEqual([{ dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true }]); // so the server sees it changed and saves nothing
  });

  it("keeps the hint for a week it opened empty with, even when the page refreshes with hours meanwhile", async () => {
    const { rerender } = render(<StaffScheduleCard staffId="emma" fullName="Emma Wilson" shifts={[]} canEdit salonId="north" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(await screen.findByText("Turn on the days Emma Wilson works to set their availability.")).toBeTruthy();
    rerender(<StaffScheduleCard staffId="emma" fullName="Emma Wilson" shifts={[monday]} canEdit salonId="north" />);
    expect(screen.getByText("Turn on the days Emma Wilson works to set their availability.")).toBeTruthy(); // still what the editor shows
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("won't save a shift that ends before it starts, and shows the server's refusal", async () => {
    mockSetWeek.mockResolvedValue({ success: false, error: "You don't have permission to delete schedules" });
    render(<StaffScheduleCard staffId="emma" fullName="Emma Wilson" shifts={[monday]} canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(await screen.findByLabelText("Monday shift 1 end"), { target: { value: "08:00" } });
    expect(screen.getByText("End time must be after start time")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save Week Schedule" }).hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByLabelText("Monday shift 1 end"), { target: { value: "12:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Week Schedule" }));
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("You don't have permission to delete schedules"));
  });

  it("won't save a week with every day off, and says what to do instead", async () => {
    render(<StaffScheduleCard staffId="emma" fullName="Emma Wilson" shifts={[monday]} canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(await screen.findByRole("switch", { name: "Enable Monday" })); // the only working day
    expect(screen.getByRole("alert").textContent).toContain("Every day is currently off, so Emma Wilson can't receive any bookings.");
    expect(screen.getByRole("alert").textContent).toContain('turn off "Takes bookings"');
    expect(screen.getByRole("button", { name: "Save Week Schedule" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("switch", { name: "Enable Monday" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Save Week Schedule" }).hasAttribute("disabled")).toBe(false);
  });

  it("for someone with no hours yet, asks for working days instead of warning about something not done", async () => {
    render(<StaffScheduleCard staffId="emma" fullName="Emma Wilson" shifts={[]} canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(await screen.findByText("Turn on the days Emma Wilson works to set their availability.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Save Week Schedule" }).hasAttribute("disabled")).toBe(true);
  });

  it("explains an empty schedule, and has no Edit for someone who can't change schedules", () => {
    const { unmount } = render(<StaffScheduleCard staffId="emma" fullName="Emma Wilson" shifts={[]} canEdit={false} />);
    expect(screen.getByText("No working hours are set, so Emma Wilson can be booked any time the salon is open.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    unmount();
    render(<StaffScheduleCard staffId="emma" fullName="Emma Wilson" shifts={[{ ...monday, isAvailable: false }]} canEdit={false} />);
    expect(screen.getByText("Not working on any day.")).toBeTruthy();
  });
}, 30000); // many Radix pickers and form steps: slow when every test file runs at once

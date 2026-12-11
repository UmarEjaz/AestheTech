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
  it("edits the whole week right on the profile, then refreshes it", async () => {
    mockSetWeek.mockResolvedValue({ success: true, data: [] });
    render(<StaffScheduleCard staffId="emma" fullName="Emma Wilson" shifts={[monday]} canEdit />);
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
      })
    );
    expect(mockToast.success).toHaveBeenCalledWith("Emma Wilson's working hours saved.");
    expect(mockRefresh).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText(/entire week at once/)).toBeNull());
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

  it("explains an empty schedule, and has no Edit for someone who can't change schedules", () => {
    const { unmount } = render(<StaffScheduleCard staffId="emma" fullName="Emma Wilson" shifts={[]} canEdit={false} />);
    expect(screen.getByText("No hours set, so Emma Wilson can be booked any time the salon is open.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    unmount();
    render(<StaffScheduleCard staffId="emma" fullName="Emma Wilson" shifts={[{ ...monday, isAvailable: false }]} canEdit={false} />);
    expect(screen.getByText("Not working on any day.")).toBeTruthy();
  });
});

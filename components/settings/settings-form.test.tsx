// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

const { mockUpdate } = vi.hoisted(() => ({ mockUpdate: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("@/lib/actions/settings", () => ({ updateSettings: (...a: unknown[]) => mockUpdate(...a), previewTimezoneOverlaps: vi.fn() }));

import { SettingsForm } from "./settings-form";
import type { SettingsData } from "@/lib/actions/settings";

const settings: SettingsData = {
  id: "set1", salonName: "AestheTech Salon", salonAddress: null, salonPhone: null, salonEmail: null, salonLogo: null, timezone: "UTC",
  currencyCode: "USD", taxRate: 0, taxNumber: null, receiptFooter: null, businessHoursStart: "09:00", businessHoursEnd: "19:00",
  appointmentInterval: 30, allowOnlineBooking: false, defaultBookingMode: "APPOINTMENT", receiptSize: "A4", loyaltyProgramEnabled: false,
  loyaltyPointsPerDollar: 1, goldThreshold: 500, platinumThreshold: 1000, memberMultiplier: 1, goldMultiplier: 1.5, platinumMultiplier: 2,
  pointsPerDollar: 1, birthdayBonusEnabled: false, birthdayBonusPoints: 50, pointsExpiryEnabled: false, pointsExpiryMonths: 12,
  allowPartialPayment: false, allowPayLater: false,
};

beforeEach((): void => {
  mockUpdate.mockReset();
});
afterEach(cleanup);

describe("SettingsForm", () => {
  it("is locked while saving (no edit can start then, to be lost when it's done), and saves only to the branch it was opened on", async () => {
    let finish: (v: unknown) => void = () => {};
    mockUpdate.mockReturnValue(new Promise((r) => { finish = r; }));
    render(<SettingsForm settings={settings} canManage />);
    const name = screen.getByLabelText("Salon Name *") as HTMLInputElement;
    fireEvent.change(name, { target: { value: "AestheTech Downtown" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(name.matches(":disabled")).toBe(true));
    // The dropdowns too, by their own setting (they open on a press, which a locked form alone doesn't stop)
    expect(document.getElementById("defaultBookingMode")!.hasAttribute("data-disabled")).toBe(true);
    expect(document.getElementById("receiptSize")!.hasAttribute("data-disabled")).toBe(true);
    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ salonName: "AestheTech Downtown" }), "set1", settings.timezone);
    expect(mockUpdate.mock.calls[0][0].timezone).toBeUndefined(); // not changed here: not sent, so it never puts back an older one
    finish({ success: true, data: { ...settings, salonName: "AestheTech Downtown" } });
    await waitFor(() => expect(name.matches(":disabled")).toBe(false));
  }, 15_000); // the whole form renders: slow on a busy machine
});

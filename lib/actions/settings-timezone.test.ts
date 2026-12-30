// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

const { db, mockClashes } = vi.hoisted(() => ({
  db: { settings: { findUnique: vi.fn(), update: vi.fn() }, loyaltyPoints: { updateMany: vi.fn() } },
  mockClashes: vi.fn(async (..._a: unknown[]): Promise<{ clashes: string[]; more: number }> => ({ clashes: [], more: 0 })),
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: vi.fn(async () => ({ userId: "u1", role: "OWNER", roleId: "r_owner", isSuperAdmin: false, salonId: "karachi" })), checkAuthBasic: vi.fn() }));
vi.mock("./audit", () => ({ logAudit: vi.fn() }));
vi.mock("@/lib/redis", () => ({ invalidateDashboardCache: vi.fn() }));
vi.mock("@/lib/permissions", () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock("./modules", () => ({ isModuleEnabled: vi.fn(async () => true) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const { onlyHere } = vi.hoisted(() => ({ onlyHere: async (id: string): Promise<boolean> => id === "karachi" }));
vi.mock("@/lib/schedule-visibility", () => ({ schedulesVisibleLater: vi.fn(() => onlyHere) }));
vi.mock("@/lib/schedule-conflicts", () => ({ shiftsOverlappingElsewhere: (...a: unknown[]): Promise<{ clashes: string[]; more: number }> => mockClashes(...a) }));

import { updateSettings, previewTimezoneOverlaps } from "./settings";
import { checkAuth } from "@/lib/auth-helpers";
import { hasPermission } from "@/lib/permissions";
import { isModuleEnabled } from "./modules";

const saved = {
  id: "set1", salonId: "karachi", timezone: "Asia/Karachi", defaultBookingMode: "APPOINTMENT", receiptSize: "A4", taxRate: 0,
  memberMultiplier: 1, goldMultiplier: 1.5, platinumMultiplier: 2, goldThreshold: 500, platinumThreshold: 1000,
  pointsPerDollar: 1, birthdayBonusPoints: 50, pointsExpiryMonths: 12,
};
const CLASH = "Emma Wilson's Monday 09:00–10:00 shift here overlaps their shift at London.";

beforeEach((): void => {
  vi.clearAllMocks();
  db.settings.findUnique.mockResolvedValue(saved);
  db.settings.update.mockImplementation(async ({ data }: { data: object }) => ({ ...saved, ...data }));
});

describe("changing a branch's timezone", () => {
  it("is saved even when it makes someone's shifts overlap theirs at another branch, and names each one", async () => {
    mockClashes.mockResolvedValueOnce({ clashes: [CLASH], more: 0 });
    const result = await updateSettings({ timezone: "Europe/London" });
    expect(result.success && result.data.shiftClashes).toEqual({ clashes: [CLASH], more: 0 });
    expect(db.settings.update).toHaveBeenCalled();
    expect(mockClashes).toHaveBeenCalledWith(db, "karachi", "Europe/London", { describes: onlyHere }); // another branch described only where you may see its schedules
  });

  it("won't put a timezone over one someone else saved since the page was opened", async () => {
    expect(await updateSettings({ timezone: "Europe/London" }, undefined, "Asia/Dubai")).toEqual({ success: false, error: "Someone else changed the timezone to Asia/Karachi since this page was opened, so nothing was saved. Refresh the page and try again." });
    expect(db.settings.update).not.toHaveBeenCalled();
    expect(mockClashes).not.toHaveBeenCalled();    // ...and over the one it was opened with even when another save lands between the check and the save
    const { Prisma } = await import("@prisma/client");
    db.settings.update.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("not found", { code: "P2025", clientVersion: "x" }));
    expect(await updateSettings({ timezone: "Europe/London" }, undefined, "Asia/Karachi")).toEqual({ success: false, error: "Someone else changed the timezone since this page was opened, so nothing was saved. Refresh the page and try again." });
    expect(db.settings.update.mock.calls[0][0].where).toEqual({ id: "set1", timezone: "Asia/Karachi" });
  });

  it("isn't checked when the timezone stays the same, and a failed check doesn't fail the save", async () => {
    const same = await updateSettings({ timezone: "Asia/Karachi" });
    expect(same.success && same.data.shiftClashes).toBeUndefined();
    expect(mockClashes).not.toHaveBeenCalled();
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockClashes.mockRejectedValueOnce(new Error("db down"));
    const moved = await updateSettings({ timezone: "Europe/London" });
    expect(moved.success && moved.data.shiftClashes).toBeUndefined();
  });

  it("gives only how many overlaps to someone who can't open Schedules (not whose shifts or when)", async () => {
    mockClashes.mockResolvedValueOnce({ clashes: [CLASH], more: 2 });
    vi.mocked(hasPermission).mockResolvedValueOnce(false);
    const result = await updateSettings({ timezone: "Europe/London" });
    expect(result.success && result.data.shiftClashes).toEqual({ clashes: [], more: 3 });
  });

  it("still says it's saved when checking who may see the list fails after saving (giving only the count)", async () => {
    mockClashes.mockResolvedValueOnce({ clashes: [CLASH], more: 0 });
    vi.mocked(isModuleEnabled).mockRejectedValueOnce(new Error("redis down"));
    const result = await updateSettings({ timezone: "Europe/London" });
    expect(result.success && result.data.shiftClashes).toEqual({ clashes: [], more: 1 });
  });

  it("is refused, saving nothing, when the branch you're using changed since the page opened", async () => {
    expect(await updateSettings({ timezone: "Europe/London" }, "set_other")).toEqual({ success: false, error: expect.stringContaining("switched to another branch") });
    expect(db.settings.update).not.toHaveBeenCalled();
    expect((await updateSettings({ timezone: "Europe/London" }, "set1")).success).toBe(true);
  });
});

describe("checking a timezone before it's saved", () => {
  it("lists the shifts it would newly make overlap (not those overlapping already), without saving anything", async () => {
    mockClashes.mockResolvedValueOnce({ clashes: [CLASH], more: 2 });
    expect(await previewTimezoneOverlaps("Europe/London")).toEqual({ success: true, data: { clashes: [CLASH], more: 2, canSeeSchedules: true } });
    expect(mockClashes).toHaveBeenCalledWith(db, "karachi", "Europe/London", { except: "Asia/Karachi", describes: onlyHere });
    expect(db.settings.update).not.toHaveBeenCalled();
  });

  it("gives only how many to someone who can't open Schedules", async () => {
    mockClashes.mockResolvedValueOnce({ clashes: [CLASH], more: 2 });
    vi.mocked(hasPermission).mockResolvedValueOnce(false);
    expect(await previewTimezoneOverlaps("Europe/London")).toEqual({ success: true, data: { clashes: [], more: 3, canSeeSchedules: false } });
  });

  it("says whether they can open the Schedules page to fix them: allowed to see schedules, with the module on", async () => {
    vi.mocked(hasPermission).mockResolvedValueOnce(false);
    expect(await previewTimezoneOverlaps("Europe/London")).toMatchObject({ success: true, data: { canSeeSchedules: false } });
    expect(hasPermission).toHaveBeenCalledWith("r_owner", "schedules:view", false, "karachi", "u1");
    vi.mocked(isModuleEnabled).mockResolvedValueOnce(false);
    expect(await previewTimezoneOverlaps("Europe/London")).toMatchObject({ success: true, data: { canSeeSchedules: false } });
    expect(isModuleEnabled).toHaveBeenCalledWith("karachi", "schedules");
    vi.mocked(checkAuth).mockResolvedValueOnce({ userId: "sa", role: "OWNER", roleId: "r_owner", isSuperAdmin: true, salonId: "karachi" });
    vi.mocked(isModuleEnabled).mockResolvedValueOnce(false);
    expect(await previewTimezoneOverlaps("Europe/London")).toMatchObject({ data: { canSeeSchedules: true } }); // a super admin opens it anyway
  });

  it("finds nothing when it isn't a change, and refuses a timezone that doesn't exist", async () => {
    expect(await previewTimezoneOverlaps("Asia/Karachi")).toEqual({ success: true, data: { clashes: [], more: 0, canSeeSchedules: true } });
    expect(mockClashes).not.toHaveBeenCalled();
    expect(await previewTimezoneOverlaps("Mars/Olympus")).toEqual({ success: false, error: "Invalid timezone" });
  });

  it("is only for someone who can manage settings, and says so when the check fails", async () => {
    vi.mocked(checkAuth).mockResolvedValueOnce(null);
    expect(await previewTimezoneOverlaps("Europe/London")).toEqual({ success: false, error: "You don't have permission to do this." });
    expect(checkAuth).toHaveBeenCalledWith("settings:manage");
    db.settings.findUnique.mockResolvedValueOnce(null);
    expect(await previewTimezoneOverlaps("Europe/London")).toEqual({ success: false, error: "Settings not found" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockClashes.mockRejectedValueOnce(new Error("db down"));
    expect(await previewTimezoneOverlaps("Europe/London")).toEqual({ success: false, error: "Couldn't check the shifts for that timezone. Please try again." });
  });
});

// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

const { db, mockClashes } = vi.hoisted(() => ({
  db: { settings: { findUnique: vi.fn(), update: vi.fn() }, loyaltyPoints: { updateMany: vi.fn() } },
  mockClashes: vi.fn(async (..._a: unknown[]): Promise<string[]> => []),
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: vi.fn(async () => ({ userId: "u1", role: "OWNER", salonId: "karachi" })), checkAuthBasic: vi.fn() }));
vi.mock("./audit", () => ({ logAudit: vi.fn() }));
vi.mock("@/lib/redis", () => ({ invalidateDashboardCache: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/schedule-conflicts", () => ({ shiftsClashingAfterTimezone: (...a: unknown[]): Promise<string[]> => mockClashes(...a) }));

import { updateSettings } from "./settings";

const saved = {
  id: "set1", salonId: "karachi", timezone: "Asia/Karachi", defaultBookingMode: "APPOINTMENT", receiptSize: "A4", taxRate: 0,
  memberMultiplier: 1, goldMultiplier: 1.5, platinumMultiplier: 2, goldThreshold: 500, platinumThreshold: 1000,
  pointsPerDollar: 1, birthdayBonusPoints: 50, pointsExpiryMonths: 12,
};
const CLASH = "Emma Wilson's Monday 09:00–10:00 shift here now overlaps their shift at London.";

beforeEach((): void => {
  vi.clearAllMocks();
  db.settings.findUnique.mockResolvedValue(saved);
  db.settings.update.mockImplementation(async ({ data }: { data: object }) => ({ ...saved, ...data }));
});

describe("changing a branch's timezone", () => {
  it("is saved even when it makes someone's shifts overlap theirs at another branch, and names each one", async () => {
    mockClashes.mockResolvedValueOnce([CLASH]);
    const result = await updateSettings({ timezone: "Europe/London" });
    expect(result.success && result.data.shiftClashes).toEqual([CLASH]);
    expect(db.settings.update).toHaveBeenCalled();
    expect(mockClashes).toHaveBeenCalledWith(db, "karachi", "Europe/London");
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
});

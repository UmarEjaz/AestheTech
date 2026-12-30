// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

// The Schedules page's box of shifts that overlap shifts at another branch: worked out fresh, with this branch's
// own timezone, for whoever can see schedules here.

const { db, mockCheckAuth, mockOverlaps } = vi.hoisted(() => ({
  db: { settings: { findUnique: vi.fn() } },
  mockCheckAuth: vi.fn(),
  mockOverlaps: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("./audit", () => ({ logAudit: vi.fn() }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: (...a: unknown[]): unknown => mockCheckAuth(...a), checkAuthBasic: vi.fn() }));
vi.mock("@/lib/permissions", () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock("./modules", () => ({ isModuleEnabled: vi.fn(async () => true) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const onlyHere = async (id: string): Promise<boolean> => id === "karachi";
const { mockLater } = vi.hoisted(() => ({ mockLater: vi.fn() }));
vi.mock("@/lib/schedule-visibility", () => ({ schedulesVisibleLater: (...a: unknown[]): unknown => mockLater(...a) }));
vi.mock("@/lib/schedule-conflicts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/schedule-conflicts")>()),
  shiftsOverlappingElsewhere: (...a: unknown[]): unknown => mockOverlaps(...a),
}));

import { getShiftOverlaps } from "./schedule";

const found = { clashes: ["Emma Wilson's Monday 09:00–10:00 shift here overlaps their Monday 09:00–10:00 shift at London."], more: 0 };

beforeEach((): void => {
  vi.clearAllMocks();
  mockCheckAuth.mockResolvedValue({ userId: "u1", salonId: "karachi" });
  db.settings.findUnique.mockResolvedValue({ timezone: "Asia/Karachi" });
  mockOverlaps.mockResolvedValue(found);
  mockLater.mockReturnValue(onlyHere);
});

describe("getShiftOverlaps", () => {
  it("checks this branch's shifts in its own timezone, for someone who can see schedules", async () => {
    expect(await getShiftOverlaps()).toEqual({ success: true, data: found });
    expect(mockCheckAuth).toHaveBeenCalledWith("schedules:view");
    // every one, not only the first hundred; another branch's shifts described only where you may see its schedules
    expect(mockOverlaps).toHaveBeenCalledWith(db, "karachi", "Asia/Karachi", { max: Infinity, describes: onlyHere });
    expect(mockLater).toHaveBeenCalledWith({ userId: "u1", salonId: "karachi" }); // for the person signed in
  });

  it("uses UTC for a branch with no timezone saved", async () => {
    db.settings.findUnique.mockResolvedValue(null);
    await getShiftOverlaps();
    expect(mockOverlaps).toHaveBeenCalledWith(db, "karachi", "UTC", { max: Infinity, describes: onlyHere });
  });

  it("refuses someone who can't see schedules, and says so when the check fails", async () => {
    mockCheckAuth.mockResolvedValueOnce(null);
    expect(await getShiftOverlaps()).toEqual({ success: false, error: "You don't have permission to do this." });
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockOverlaps.mockRejectedValueOnce(new Error("db down"));
    expect(await getShiftOverlaps()).toEqual({ success: false, error: "Couldn't check for overlapping shifts" });
  });
});

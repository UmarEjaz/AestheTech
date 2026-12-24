import { describe, it, expect, vi, beforeEach } from "vitest";

// A Schedules page (or a staff profile) shows one branch's shifts. If you switch to another branch in another tab,
// a save from the old page changes nothing, instead of landing at the branch you switched to.

const { mockCheckAuth, db } = vi.hoisted(() => ({
  mockCheckAuth: vi.fn(),
  db: {
    user: { count: vi.fn() },
    settings: { findUnique: vi.fn(async () => ({ timezone: "UTC" })) },
    schedule: { findMany: vi.fn(async (): Promise<object[]> => []), deleteMany: vi.fn() },
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("./audit", () => ({ logAudit: vi.fn() }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: () => mockCheckAuth(), checkAuthBasic: () => mockCheckAuth() }));
vi.mock("@/lib/permissions", () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock("./modules", () => ({ isModuleEnabled: vi.fn(async () => true) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/schedule-visibility", () => ({ schedulesVisibleLater: () => async (): Promise<boolean> => true }));

import { copySchedule, createSchedule, setWeekSchedule } from "./schedule";

const SWITCHED = { success: false, error: "You've switched to another branch since this page was opened, so nothing was saved. Refresh the page and try again." };
const monday = { dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR" as const, isAvailable: true };

beforeEach((): void => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  mockCheckAuth.mockResolvedValue({ userId: "u1", role: "OWNER", roleId: "r1", salonId: "branch_b", isSuperAdmin: false }); // using Branch B now
});

describe("a save from a page opened at another branch than the one you're using now", () => {
  it("adding a shift changes nothing", async () => {
    expect(await createSchedule({ staffId: "s9", ...monday }, "branch_a")).toEqual(SWITCHED);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("setting a whole week changes nothing; from the branch it was opened at, it's checked as usual", async () => {
    expect(await setWeekSchedule({ staffId: "s9", schedules: [monday] }, "branch_a")).toEqual(SWITCHED);
    expect(db.$transaction).not.toHaveBeenCalled();
    db.user.count.mockResolvedValue(0);
    expect(await setWeekSchedule({ staffId: "s9", schedules: [monday] }, "branch_b")).toEqual({ success: false, error: "Staff member not found or inactive" });
  });

  it("setting a whole week changes nothing when someone else changed it since the editor opened (theirs is kept)", async () => {
    db.user.count.mockResolvedValue(1);
    db.schedule.findMany.mockResolvedValueOnce([{ ...monday, endTime: "13:00" }]); // shortened meanwhile
    expect(await setWeekSchedule({ staffId: "s9", schedules: [{ ...monday, dayOfWeek: 2 }], was: [monday] }, "branch_b")).toEqual({ success: false, error: "Someone else changed these working hours since you opened them, so nothing was saved. Close this, refresh the page and try again." });
    expect(db.schedule.deleteMany).not.toHaveBeenCalled();
  });

  it("copying a week changes nothing", async () => {
    expect(await copySchedule("s1", "s9", "branch_a")).toEqual(SWITCHED);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

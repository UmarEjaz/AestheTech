import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Prisma } from "@prisma/client";

// Staff schedules stay inside the salon the actor is signed in to (branch_b here): reads, writes and the
// audit rows they leave. A person's shifts at other branches only count for clash checks.

const { mockLogAudit, mockCheckAuth, db } = vi.hoisted(() => ({
  mockLogAudit: vi.fn(),
  mockCheckAuth: vi.fn(),
  db: {
    user: { count: vi.fn() },
    userSalon: { findMany: vi.fn() },
    schedule: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), deleteMany: vi.fn() },
    settings: { findUnique: vi.fn(async () => ({ timezone: "UTC" })) }, // the branch's timezone, for shift clashes
    $transaction: vi.fn(),
    $executeRaw: vi.fn(), // the per-person schedule lock
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("./audit", () => ({ logAudit: (...a: unknown[]) => mockLogAudit(...a) }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: () => mockCheckAuth(), checkAuthBasic: () => mockCheckAuth() }));
vi.mock("@/lib/permissions", () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock("./modules", () => ({ isModuleEnabled: vi.fn(async () => true) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const { mockSees } = vi.hoisted(() => ({ mockSees: vi.fn(async (_id: string): Promise<boolean> => true) })); // may see every branch's schedules, unless a test says not
const { mockLater } = vi.hoisted(() => ({ mockLater: vi.fn() }));
vi.mock("@/lib/schedule-visibility", () => ({ schedulesVisibleLater: (...a: unknown[]): unknown => mockLater(...a) }));

import {
  getSchedules,
  getStaffSchedule,
  getSchedule,
  getStaffWithSchedules,
  getAvailabilityForDate,
  createSchedule,
  setWeekSchedule,
  copySchedule,
  updateSchedule,
  deleteSchedule,
  reassignSchedule,
} from "./schedule";
import { hasPermission } from "@/lib/permissions";
import { ALL_DAYS_OFF_MESSAGE, LAST_SHIFT_MESSAGE } from "@/lib/validations/schedule";

/** The salon of the one audit row the action wrote (fails if it wrote none, or more than one). */
const loggedSalon = (): unknown => {
  expect(mockLogAudit).toHaveBeenCalledTimes(1);
  return mockLogAudit.mock.calls[0][0].salonId;
};

/** A Saturday shift they keep here: after a change, they still have a working day (and it clashes with nothing below). */
const WORKING = { dayOfWeek: 6, startTime: "09:00", endTime: "10:00", isAvailable: true, salonId: "branch_b", salon: { name: "Branch B" } };

beforeEach((): void => {
  mockSees.mockReset().mockResolvedValue(true); // may see every branch's schedules, unless a test says not
  mockLater.mockReset().mockReturnValue(mockSees);
  vi.clearAllMocks();
  db.schedule.findMany.mockResolvedValue([WORKING]);
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  vi.mocked(hasPermission).mockResolvedValue(true);
  mockCheckAuth.mockResolvedValue({ userId: "u1", role: "OWNER", roleId: "r1", salonId: "branch_b", isSuperAdmin: false });
});

afterEach((): void => {
  vi.restoreAllMocks(); // undo the console.error silencing spy, even when a test fails early
});

describe("schedule reads show only the actor's own salon's shifts", () => {
  beforeEach((): void => {
    db.schedule.findMany.mockResolvedValue([]);
  });

  it("the list, filtered or not", async () => {
    await getSchedules();
    expect(db.schedule.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { salonId: "branch_b" } }));
    await getSchedules({ staffId: "s1", dayOfWeek: 0 });
    expect(db.schedule.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { salonId: "branch_b", staffId: "s1", dayOfWeek: 0 } }));
  });

  it("one person's week", async () => {
    await getStaffSchedule("s1");
    expect(db.schedule.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { staffId: "s1", salonId: "branch_b" } }));
  });

  it("a single shift: another salon's is not found", async () => {
    db.schedule.findUnique.mockResolvedValue({ id: "sch1", salonId: "branch_a" });
    expect(await getSchedule("sch1")).toEqual({ success: false, error: "Schedule not found" });
    db.schedule.findUnique.mockResolvedValue({ id: "sch1", salonId: "branch_b" });
    expect(await getSchedule("sch1")).toEqual({ success: true, data: { id: "sch1", salonId: "branch_b" } });
  });

  it("the staff list: this salon's members, with only their shifts here and their role here", async () => {
    const shifts = [{ id: "sch1", dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true }];
    db.userSalon.findMany.mockResolvedValue([
      { user: { id: "s1", firstName: "Sam", lastName: "Lee", email: "sam@example.com", schedules: shifts }, roleDefinition: { name: "Stylist", slug: "stylist" } },
    ]);
    const result = await getStaffWithSchedules();
    const query = db.userSalon.findMany.mock.calls[0][0];
    expect(query.where).toEqual({ salonId: "branch_b", isActive: true, user: { isActive: true, isSuperAdmin: false } }); // no super admins
    expect(query.select.user.select.schedules.where).toEqual({ salonId: "branch_b" });
    expect(result).toEqual({
      success: true,
      data: [{ id: "s1", firstName: "Sam", lastName: "Lee", email: "sam@example.com", role: "stylist", roleLabel: "Stylist", schedules: shifts }],
    });
  });

  it("who works on a given day", async () => {
    db.schedule.findMany.mockResolvedValue([
      { staffId: "s1", staff: { firstName: "Sam", lastName: "Lee" }, startTime: "09:00", endTime: "17:00", isAvailable: true },
    ]);
    const result = await getAvailabilityForDate(new Date(2026, 10, 2, 12)); // a Monday, local time
    expect(db.schedule.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { dayOfWeek: 1, salonId: "branch_b" } }));
    expect(result).toEqual({ success: true, data: [{ staffId: "s1", staffName: "Sam Lee", startTime: "09:00", endTime: "17:00", isAvailable: true }] });
  });

  it("asks for nothing when not signed in", async () => {
    mockCheckAuth.mockResolvedValue(null);
    expect(await getSchedules()).toEqual({ success: false, error: "You don't have permission to do this." });
    expect(db.schedule.findMany).not.toHaveBeenCalled();
  });
});

describe("schedules: only the actor's own salon's can be changed", () => {
  const ownSalonOnly = { where: { id: "sch1", salonId: "branch_b" } };

  it("won't update another salon's schedule", async () => {
    db.schedule.findUnique.mockResolvedValue(null);
    const result = await updateSchedule("sch1", { staffId: "s1", dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true });
    expect(result).toEqual({ success: false, error: "Schedule not found" });
    expect(db.schedule.findUnique).toHaveBeenCalledWith(ownSalonOnly);
    expect(mockLogAudit).not.toHaveBeenCalled();
  });

  it("won't move another salon's schedule to a new day", async () => {
    db.schedule.findUnique.mockResolvedValue(null);
    expect(await reassignSchedule("sch1", 2)).toEqual({ success: false, error: "Schedule not found" });
    expect(db.schedule.findUnique).toHaveBeenCalledWith(ownSalonOnly);
  });

  describe("within the actor's own salon, the write itself is scoped too", () => {
    const shift = { id: "sch1", staffId: "s1", dayOfWeek: 1, startTime: "09:00", endTime: "17:00", isAvailable: true };
    beforeEach((): void => {
      db.schedule.findUnique.mockResolvedValue(shift);
      db.schedule.findMany.mockResolvedValue([WORKING]); // no overlapping shifts, and a working day left
      db.schedule.update.mockResolvedValue(shift);
    });

    it("update", async () => {
      expect((await updateSchedule("sch1", { ...shift, shiftType: "REGULAR" })).success).toBe(true);
      expect(db.schedule.update).toHaveBeenCalledWith(expect.objectContaining(ownSalonOnly));
      expect(loggedSalon()).toBe("branch_b");
    });

    it("an edit takes the person's lock before reading the shift it checks, so it can't check a stale copy", async () => {
      // Before the lock it only learns whose shift it is; a save that got in first moved the shift to 13:00-18:00.
      db.schedule.findUnique.mockResolvedValueOnce({ staffId: "s1" }).mockResolvedValueOnce({ ...shift, startTime: "13:00", endTime: "18:00" });
      expect((await reassignSchedule("sch1", 2)).success).toBe(true);
      expect(db.$executeRaw.mock.calls[0].slice(1)).toEqual(["staff-schedule", "s1"]);
      expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.schedule.findUnique.mock.invocationCallOrder[1]);
      // The clash check used the fresh times, on the new day.
      expect(db.schedule.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { staffId: "s1", id: { not: "sch1" } } }));
      db.schedule.findMany.mockResolvedValue([{ dayOfWeek: 2, startTime: "17:00", endTime: "18:00", salonId: "north", isAvailable: true, salon: { name: "North" } }]); // clashes with 13-18, not 09-17
      db.schedule.findUnique.mockResolvedValueOnce({ staffId: "s1" }).mockResolvedValueOnce({ ...shift, startTime: "13:00", endTime: "18:00" });
      expect(await reassignSchedule("sch1", 2)).toEqual({
        success: false,
        error: "Cannot move: overlaps with existing shift (17:00 - 18:00 on Tuesday at North)",
      });
    });

    it("a clash when adding, editing or moving one shift is refused with its message, not logged as a fault", async () => {
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      const clashing = [{ dayOfWeek: 1, startTime: "08:00", endTime: "10:00", salonId: "north", isAvailable: true, salon: { name: "North" } }];
      db.user.count.mockResolvedValue(1);
      db.schedule.findMany.mockResolvedValue(clashing);
      expect(await createSchedule({ staffId: "s1", dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true })).toEqual({
        success: false,
        error: "Schedule overlaps with existing shift (08:00 - 10:00 on Monday at North)",
      });
      db.schedule.findUnique.mockResolvedValueOnce({ staffId: "s1" }).mockResolvedValueOnce(shift);
      expect(await updateSchedule("sch1", { staffId: "s1", dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true })).toEqual({
        success: false,
        error: "Schedule overlaps with existing shift (08:00 - 10:00 on Monday at North)",
      });
      db.schedule.findUnique.mockResolvedValueOnce({ staffId: "s1" }).mockResolvedValueOnce(shift);
      expect(await reassignSchedule("sch1", 1)).toEqual({ success: false, error: "Cannot move: overlaps with existing shift (08:00 - 10:00 on Monday at North)" });
      expect(errorLog).not.toHaveBeenCalled();
      // Someone who can't see North's schedules is told only that it's at another branch: not its day or hours
      mockSees.mockResolvedValue(false);
      const hidden = "Schedule overlaps with existing shift at another branch";
      expect(await createSchedule({ staffId: "s1", dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true })).toEqual({ success: false, error: hidden });
      db.schedule.findUnique.mockResolvedValueOnce({ staffId: "s1" }).mockResolvedValueOnce(shift);
      expect(await updateSchedule("sch1", { staffId: "s1", dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true })).toEqual({ success: false, error: hidden });
      db.schedule.findUnique.mockResolvedValueOnce({ staffId: "s1" }).mockResolvedValueOnce(shift);
      expect(await reassignSchedule("sch1", 1)).toEqual({ success: false, error: "Cannot move: overlaps with existing shift at another branch" });
      expect(mockSees).toHaveBeenCalledWith("north");
      expect(mockLater).toHaveBeenCalledWith(await mockCheckAuth()); // asked about the person signed in
      expect(db.schedule.create).not.toHaveBeenCalled();
      expect(db.schedule.update).not.toHaveBeenCalled();
    });

    it("a real fault while saving one shift is still logged, with a generic message", async () => {
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      db.user.count.mockResolvedValue(1);
      db.$executeRaw.mockRejectedValueOnce(new Error("connection lost"));
      expect(await createSchedule({ staffId: "s1", dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true })).toEqual({
        success: false,
        error: "Failed to create schedule", // not the raw technical message
      });
      expect(errorLog).toHaveBeenCalledWith("Error creating schedule:", expect.any(Error));
    });

    it("an update also takes the lock before reading the shift it checks", async () => {
      // Another save moved the shift to Wednesday while this one waited: the check must look at Wednesday.
      db.schedule.findUnique.mockResolvedValueOnce({ staffId: "s1" }).mockResolvedValueOnce({ ...shift, dayOfWeek: 3 });
      expect((await updateSchedule("sch1", { ...shift, shiftType: "REGULAR" })).success).toBe(true);
      expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.schedule.findUnique.mock.invocationCallOrder[1]);
      expect(db.schedule.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { staffId: "s1", id: { not: "sch1" } } })); // every day: across timezones another day can clash
    });

    it("says not found when the shift was deleted while it waited for the lock", async () => {
      db.schedule.findUnique.mockResolvedValueOnce({ staffId: "s1" }).mockResolvedValueOnce(null);
      expect(await updateSchedule("sch1", { ...shift, shiftType: "REGULAR" })).toEqual({ success: false, error: "Schedule not found" });
      expect(db.$executeRaw.mock.calls[0].slice(1)).toEqual(["staff-schedule", "s1"]);
      expect(db.schedule.update).not.toHaveBeenCalled();
      expect(mockLogAudit).not.toHaveBeenCalled();
    });

    it.each([
      ["update", () => updateSchedule("sch1", { ...shift, shiftType: "REGULAR" })],
      ["move", () => reassignSchedule("sch1", 2)],
    ])("%s says not found, not a technical error, when the shift was deleted just before the write", async (label, run) => {
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      db.schedule.update.mockRejectedValue(new Prisma.PrismaClientKnownRequestError("No record", { code: "P2025", clientVersion: "6" }));
      expect(await run()).toEqual({ success: false, error: "Schedule not found" });
      expect(errorLog).not.toHaveBeenCalled();
    });

    it("move to another day", async () => {
      expect((await reassignSchedule("sch1", 2)).success).toBe(true);
      expect(db.schedule.update).toHaveBeenCalledWith(expect.objectContaining(ownSalonOnly));
      expect(loggedSalon()).toBe("branch_b");
    });

  });

  it("says a schedule it can't find to delete wasn't found, not that something broke", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    db.schedule.findUniqueOrThrow.mockRejectedValue(new Prisma.PrismaClientKnownRequestError("No record", { code: "P2025", clientVersion: "6" }));
    expect(await deleteSchedule("sch1")).toEqual({ success: false, error: "Schedule not found" });
    expect(db.schedule.findUniqueOrThrow).toHaveBeenCalledWith(expect.objectContaining(ownSalonOnly)); // looked for in this salon only
    expect(errorLog).not.toHaveBeenCalled();
    expect(mockLogAudit).not.toHaveBeenCalled();
  });

  it("won't give a shift to someone who isn't staff at this salon", async () => {
    db.user.count.mockResolvedValue(0);
    const result = await createSchedule({ staffId: "s9", dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true });
    expect(result).toEqual({ success: false, error: "Staff member not found or inactive" });
    expect(db.user.count).toHaveBeenCalledWith({
      where: { id: "s9", isActive: true, isSuperAdmin: false, userSalons: { some: { salonId: "branch_b", isActive: true } } }, // never a super admin
    });
  });

  const memberHere = { where: { id: "s9", isActive: true, isSuperAdmin: false, userSalons: { some: { salonId: "branch_b", isActive: true } } } };

  it("won't set a week of shifts for someone who isn't staff at this salon", async () => {
    db.user.count.mockResolvedValue(0);
    const result = await setWeekSchedule({ staffId: "s9", schedules: [{ dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true }] });
    expect(result).toEqual({ success: false, error: "Staff member not found or inactive" });
    expect(db.user.count).toHaveBeenCalledWith(memberHere);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("won't save a week for someone removed from this branch while the save waited for their lock", async () => {
    db.user.count.mockResolvedValueOnce(1).mockResolvedValueOnce(0); // here at first, gone once the lock is held
    const result = await setWeekSchedule({ staffId: "s9", schedules: [{ dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true }] });
    expect(result).toEqual({ success: false, error: "Staff member not found or inactive" });
    expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.user.count.mock.invocationCallOrder[1]);
    expect(db.schedule.deleteMany).not.toHaveBeenCalled();
    expect(db.schedule.create).not.toHaveBeenCalled();
  });

  it("gives a shift to active staff of this salon, and logs it here", async () => {
    db.user.count.mockResolvedValue(1);
    db.schedule.findMany.mockResolvedValue([]); // no overlaps
    db.schedule.create.mockResolvedValue({ id: "sch2" });
    const result = await createSchedule({ staffId: "s9", dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true });
    expect(result.success).toBe(true);
    expect(db.user.count).toHaveBeenCalledWith(memberHere);
    expect(db.schedule.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ salonId: "branch_b", staffId: "s9" }) }));
    expect(loggedSalon()).toBe("branch_b");
  });

  describe("a week of shifts that clashes with one the person has at another branch", () => {
    const elsewhere = { dayOfWeek: 1, startTime: "08:00", endTime: "12:00", salonId: "north", isAvailable: true, salon: { name: "North" } }; // what's left after this branch's are cleared
    const clash = "This overlaps a shift they already have (08:00 - 12:00 on Monday at North).";
    /** The person's lock came first, then this branch's shifts were cleared, then the clash check looked at every branch. */
    const checkedAfterClearing = (): void => {
      const lastRead = db.schedule.findMany.mock.calls.length - 1;
      expect(db.schedule.findMany.mock.calls[lastRead][0]).toEqual(expect.objectContaining({ where: { staffId: "s9" } }));
      expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.schedule.deleteMany.mock.invocationCallOrder[0]);
      expect(db.schedule.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(db.schedule.findMany.mock.invocationCallOrder[lastRead]);
      expect(db.$executeRaw.mock.calls[0].slice(1)).toEqual(["staff-schedule", "s9"]);
    };
    beforeEach((): void => {
      db.user.count.mockResolvedValue(1);
    });

    it("isn't set, and isn't logged as a fault", async () => {
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      db.schedule.findMany.mockResolvedValueOnce([]).mockResolvedValue([elsewhere]);
      const result = await setWeekSchedule({ staffId: "s9", schedules: [{ dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true }] });
      expect(result).toEqual({ success: false, error: clash });
      expect(db.schedule.create).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
      checkedAfterClearing();
    });

    it("is refused without that branch's day or hours for someone who can't see its schedules", async () => {
      mockSees.mockResolvedValue(false);
      db.schedule.findMany.mockResolvedValueOnce([]).mockResolvedValue([elsewhere]);
      expect(await setWeekSchedule({ staffId: "s9", schedules: [{ dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true }] })).toEqual({ success: false, error: "This overlaps a shift they already have at another branch." });
      db.schedule.findMany
        .mockResolvedValueOnce([{ dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true }]) // copying: the source's
        .mockResolvedValueOnce([]) // the target's at this branch
        .mockResolvedValue([elsewhere]);
      expect(await copySchedule("s1", "s9")).toEqual({ success: false, error: "This overlaps a shift they already have at another branch." });
    });

    it("but a shift marked Off at the other branch isn't work there, so it doesn't clash", async () => {
      db.schedule.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...elsewhere, isAvailable: false }]).mockResolvedValue([WORKING]);
      db.schedule.create.mockResolvedValue({ id: "sch2" });
      expect((await setWeekSchedule({ staffId: "s9", schedules: [{ dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true }] })).success).toBe(true);
    });

    it("isn't copied", async () => {
      db.schedule.findMany
        .mockResolvedValueOnce([{ dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR", isAvailable: true }]) // the source's
        .mockResolvedValueOnce([]) // the target's at this branch
        .mockResolvedValue([elsewhere]);
      expect(await copySchedule("s1", "s9")).toEqual({ success: false, error: clash });
      expect(db.schedule.create).not.toHaveBeenCalled();
      checkedAfterClearing();
    });
  });

  describe("which permission a week save needs is decided after the person's lock", () => {
    const monday = [{ dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR" as const, isAvailable: true }];
    beforeEach((): void => {
      db.user.count.mockResolvedValue(1);
    });

    it("counts a Monday shift another save added while this one waited, so it needs update", async () => {
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.mocked(hasPermission).mockImplementation(async (_r, p) => p !== "schedules:update");
      db.schedule.findMany.mockResolvedValue([{ dayOfWeek: 1 }]); // what the person has here once the lock is held
      const result = await setWeekSchedule({ staffId: "s9", schedules: monday });
      expect(result).toEqual({ success: false, error: "You don't have permission to update schedules" });
      expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.schedule.findMany.mock.invocationCallOrder[0]);
      expect(db.schedule.findMany).toHaveBeenCalledWith({ where: { staffId: "s9", salonId: "branch_b" }, select: { dayOfWeek: true, startTime: true, endTime: true, shiftType: true, isAvailable: true } }); // the whole week, also to see it unchanged
      expect(db.schedule.deleteMany).not.toHaveBeenCalled();
      expect(db.schedule.create).not.toHaveBeenCalled();
      expect(mockLogAudit).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled(); // a refusal, not a fault
    });

    it("counts shifts another save removed while this one waited, so a copy needs create", async () => {
      vi.mocked(hasPermission).mockImplementation(async (_r, p) => p !== "schedules:create");
      db.schedule.findMany.mockResolvedValueOnce(monday).mockResolvedValue([]); // the source's, then the target's under the lock
      expect(await copySchedule("s1", "s9")).toEqual({ success: false, error: "You don't have permission to create schedules" });
      expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.schedule.findMany.mock.invocationCallOrder[1]);
      expect(db.schedule.deleteMany).not.toHaveBeenCalled();
      expect(mockLogAudit).not.toHaveBeenCalled();
    });

    it("needs delete when a week drops days they have", async () => {
      vi.mocked(hasPermission).mockImplementation(async (_r, p) => p !== "schedules:delete");
      db.schedule.findMany.mockResolvedValue([{ dayOfWeek: 1 }, { dayOfWeek: 2 }]);
      expect(await setWeekSchedule({ staffId: "s9", schedules: monday })).toEqual({ success: false, error: "You don't have permission to delete schedules" });
      expect(db.schedule.deleteMany).not.toHaveBeenCalled();
      expect(mockLogAudit).not.toHaveBeenCalled();
      // Asked before the save opens, not from inside it (that could wait on its own connection)
      const asked = Math.max(...vi.mocked(hasPermission).mock.invocationCallOrder);
      expect(asked).toBeLessThan(db.$transaction.mock.invocationCallOrder[0]);
    });

    it("needs delete when a copy drops days the person has, and names everything missing", async () => {
      vi.mocked(hasPermission).mockImplementation(async (_r, p) => p === "schedules:create");
      db.schedule.findMany.mockResolvedValueOnce(monday).mockResolvedValue([{ dayOfWeek: 1 }, { dayOfWeek: 2 }]); // copying Monday over Mon + Tue
      expect(await copySchedule("s1", "s9")).toEqual({ success: false, error: "You don't have permission to update schedules and delete schedules" });
      expect(db.schedule.deleteMany).not.toHaveBeenCalled();
    });

    it("refuses a week with every day off, which would leave them bookable any time (nothing saved) or never (all off)", async () => {
      db.schedule.findMany.mockResolvedValue([{ dayOfWeek: 1 }, { dayOfWeek: 2 }]);
      for (const schedules of [[], monday.map((s) => ({ ...s, isAvailable: false }))]) {
        const result = await setWeekSchedule({ staffId: "s9", schedules });
        expect(result).toMatchObject({ success: false, error: expect.stringContaining("Every day would be off") });
      }
      expect(db.schedule.deleteMany).not.toHaveBeenCalled();
      expect(mockLogAudit).not.toHaveBeenCalled();
    });

    it("still needs create to add a first day for someone with no shifts here", async () => {
      vi.mocked(hasPermission).mockImplementation(async (_r, p) => p !== "schedules:create");
      db.schedule.findMany.mockResolvedValue([]);
      expect(await setWeekSchedule({ staffId: "s9", schedules: monday })).toEqual({ success: false, error: "You don't have permission to create schedules" });
      expect(db.schedule.create).not.toHaveBeenCalled();
    });

    it("allows it with every permission it needs", async () => {
      db.schedule.findMany.mockResolvedValueOnce([{ dayOfWeek: 1 }, { dayOfWeek: 2 }]).mockResolvedValueOnce([]).mockResolvedValue([WORKING]);
      db.schedule.create.mockResolvedValue({ id: "sch3" });
      expect((await setWeekSchedule({ staffId: "s9", schedules: monday })).success).toBe(true);
      expect(vi.mocked(hasPermission).mock.calls.map((c) => c[1])).toEqual(expect.arrayContaining(["schedules:update", "schedules:delete"]));
      expect(loggedSalon()).toBe("branch_b");
    });

    it("refuses someone with no say over schedules before looking anything up or taking the lock", async () => {
      vi.mocked(hasPermission).mockResolvedValue(false);
      const refused = { success: false, error: "You don't have permission to change schedules" };
      expect(await setWeekSchedule({ staffId: "s9", schedules: monday })).toEqual(refused);
      expect(await copySchedule("s1", "s9")).toEqual(refused);
      expect(db.user.count).not.toHaveBeenCalled();
      expect(db.schedule.findMany).not.toHaveBeenCalled();
      expect(db.$executeRaw).not.toHaveBeenCalled();
    });
  });

  it("won't copy a week of shifts to someone who isn't staff at this salon", async () => {
    db.schedule.findMany.mockResolvedValue([{ dayOfWeek: 1, startTime: "09:00", endTime: "17:00" }]);
    db.user.count.mockResolvedValue(0);
    expect(await copySchedule("s1", "s9")).toEqual({ success: false, error: "Staff member not found or inactive" });
    expect(mockLogAudit).not.toHaveBeenCalled();
  });

  it("deletes only within the actor's salon, and logs it there", async () => {
    db.schedule.findUniqueOrThrow.mockResolvedValue({ id: "sch1", staffId: "s1", isAvailable: true });
    db.schedule.findMany.mockResolvedValue([{ isAvailable: true }]); // another working day left
    db.schedule.delete.mockResolvedValue({ staffId: "s1", dayOfWeek: 1, startTime: "09:00", endTime: "17:00" });
    expect((await deleteSchedule("sch1")).success).toBe(true);
    expect(db.schedule.delete).toHaveBeenCalledWith(expect.objectContaining(ownSalonOnly));
    expect(loggedSalon()).toBe("branch_b");
  });

  describe("never leaves someone without a working day here: one rule, checked on the week as saved, however it's saved", () => {
    const monday = { staffId: "s1", dayOfWeek: 1, startTime: "09:00", endTime: "17:00", shiftType: "REGULAR" as const };
    /** Their shifts here as the save would leave them (the last read, after the change; the database undoes the change on a refusal). */
    const leaves = (rows: { isAvailable: boolean }[]): void => void db.schedule.findMany.mockResolvedValue(rows.map((r) => ({ ...WORKING, ...r })));
    beforeEach((): void => {
      db.schedule.findUniqueOrThrow.mockResolvedValue({ id: "sch1", staffId: "s1", isAvailable: true });
      db.schedule.findUnique.mockResolvedValue({ id: "sch1", staffId: "s1", dayOfWeek: 1, isAvailable: true });
      db.schedule.delete.mockResolvedValue({ staffId: "s1", dayOfWeek: 1, startTime: "09:00", endTime: "17:00" });
      db.user.count.mockResolvedValue(1);
    });

    it("won't remove the last shift: no hours would mean bookable any time", async () => {
      leaves([]);
      expect(await deleteSchedule("sch1")).toEqual({ success: false, error: LAST_SHIFT_MESSAGE });
      expect(db.$executeRaw.mock.calls[0].slice(1)).toEqual(["staff-schedule", "s1"]); // checked under the person's lock
      expect(db.schedule.findMany.mock.invocationCallOrder.at(-1)).toBeGreaterThan(db.schedule.delete.mock.invocationCallOrder[0]); // after the change
      expect(mockLogAudit).not.toHaveBeenCalled();
    });

    it("won't leave only days off, whether by deleting, Mark Off, or adding a lone day off", async () => {
      leaves([{ isAvailable: false }]);
      expect(await deleteSchedule("sch1")).toEqual({ success: false, error: ALL_DAYS_OFF_MESSAGE });
      expect(await updateSchedule("sch1", { ...monday, isAvailable: false })).toEqual({ success: false, error: ALL_DAYS_OFF_MESSAGE });
      expect(await createSchedule({ ...monday, isAvailable: false })).toEqual({ success: false, error: ALL_DAYS_OFF_MESSAGE });
      expect(mockLogAudit).not.toHaveBeenCalled();
    });

    it("saves when a working day is left, and lets someone with no hours get their first shift", async () => {
      leaves([{ isAvailable: true }, { isAvailable: false }]);
      expect((await deleteSchedule("sch1")).success).toBe(true);
      expect((await updateSchedule("sch1", { ...monday, isAvailable: false })).success).toBe(true);
      db.schedule.create.mockResolvedValue({ id: "sch2" });
      leaves([{ isAvailable: true }]);
      expect((await createSchedule({ ...monday, isAvailable: true })).success).toBe(true);
    });
  });
});

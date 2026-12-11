import { describe, it, expect, vi, beforeEach } from "vitest";

const { db, mockCheckAuth, mockHasPermission, mockLogAudit, mockModuleOn, mockLock, mockRefusal } = vi.hoisted(() => ({
  mockLock: vi.fn(),
  mockRefusal: vi.fn(),
  mockCheckAuth: vi.fn(),
  mockHasPermission: vi.fn(),
  mockLogAudit: vi.fn(),
  mockModuleOn: vi.fn(),
  db: {
    userSalon: { findFirst: vi.fn() },
    settings: { findFirst: vi.fn() },
    timeOff: { findMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), create: vi.fn(), delete: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/schedule-conflicts", () => ({ lockStaffSchedule: (...a: unknown[]) => mockLock(...a) }));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: (...a: unknown[]) => mockCheckAuth(...a) }));
vi.mock("@/lib/permissions", () => ({ hasPermission: (...a: unknown[]) => mockHasPermission(...a) }));
vi.mock("@/lib/actions/modules", () => ({ isModuleEnabled: (...a: unknown[]) => mockModuleOn(...a) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/staff-identity", () => ({ everyBranchRefusal: (...a: unknown[]) => mockRefusal(...a) }));
vi.mock("./audit", () => ({ logAudit: (...a: unknown[]) => mockLogAudit(...a) }));
vi.mock("@/lib/branch-authority", () => ({ loadOrg: vi.fn(async () => ({ rootId: "main", branches: [{ id: "main" }, { id: "north" }] })) }));

import { addTimeOff, getTimeOff, removeTimeOff, timeOffPermissions } from "./time-off";

const d = (day: string): Date => new Date(`${day}T00:00:00Z`);

beforeEach((): void => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
  mockCheckAuth.mockResolvedValue({ userId: "me", role: "admin", roleId: "admin", salonId: "main", isSuperAdmin: false });
  mockModuleOn.mockResolvedValue(true);
  mockRefusal.mockResolvedValue(null);
  mockHasPermission.mockResolvedValue(true);
  db.settings.findFirst.mockResolvedValue({ timezone: "UTC" });
  db.userSalon.findFirst.mockResolvedValue({ id: "us1", user: { firstName: "Emma" } });
  db.timeOff.findFirst.mockResolvedValue(null);
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  db.timeOff.create.mockResolvedValue({ id: "t1", createdAt: new Date("2026-12-09T12:00:00Z"), createdBy: { firstName: "Sarah", lastName: "Johnson" } });
});

describe("addTimeOff", () => {
  const input = { staffId: "emma", from: "2026-12-24", to: "2026-12-26", reason: " Holiday " };

  it("saves whole days off for someone working here, and logs it", async () => {
    expect(await addTimeOff(input)).toEqual({ success: true, data: { id: "t1", from: "2026-12-24", to: "2026-12-26", reason: "Holiday", addedBy: "Sarah Johnson", addedAt: "2026-12-09T12:00:00.000Z" } });
    expect(db.timeOff.create.mock.calls[0][0].data).toEqual({ salonId: "main", staffId: "emma", startDate: d("2026-12-24"), endDate: d("2026-12-26"), reason: "Holiday", createdById: "me" });
    expect(db.userSalon.findFirst.mock.calls[0][0].where).toMatchObject({ userId: "emma", salonId: "main", isActive: true });
    expect(mockLock).toHaveBeenCalledWith(db, "emma"); // one save per person at a time, so two can't overlap
    expect(mockLogAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "TIME_OFF_ADDED", salonId: "main", details: { staffId: "emma", from: "2026-12-24", to: "2026-12-26", reason: "Holiday" } }));
  });

  it("refuses days in the past, backwards dates, more than a year, overlaps, and someone not working here", async () => {
    expect(await addTimeOff({ ...input, from: "2026-12-08" })).toEqual({ success: false, error: "Time off can't start in the past." });
    expect(await addTimeOff({ ...input, to: "2026-12-23" })).toEqual({ success: false, error: "The last day off can't be before the first." });
    expect(await addTimeOff({ ...input, to: "2027-12-25" })).toEqual({ success: false, error: "Time off can be at most a year at once." });
    expect(await addTimeOff({ ...input, from: "2027-02-31", to: "2027-03-02" })).toEqual({ success: false, error: "Pick a real date" });
    db.timeOff.findFirst.mockResolvedValueOnce({ startDate: d("2026-12-25"), endDate: d("2026-12-31") }); // looked for in this organization only
    expect(await addTimeOff(input)).toEqual({ success: false, error: "Emma already has time off then (Fri 25 Dec – Thu 31 Dec 2026)." });
    db.userSalon.findFirst.mockResolvedValueOnce(null);
    expect(await addTimeOff(input)).toEqual({ success: false, error: "Staff member not found or inactive" });
    expect(db.timeOff.create).not.toHaveBeenCalled();
    expect(db.timeOff.findFirst.mock.calls.at(-1)![0].where.salon.OR).toEqual(expect.arrayContaining([{ id: "main" }]));
  });

  it("counts at every branch: needs you above them at every branch they work at, to add or remove", async () => {
    const why = "Emma also works at North, where you either don't have a role or your role isn't higher than Emma's. Only someone with a higher role than Emma at every branch Emma works at can make this change.";
    mockRefusal.mockResolvedValue(why);
    expect(await addTimeOff(input)).toEqual({ success: false, error: why });
    expect(mockRefusal).toHaveBeenCalledWith(expect.objectContaining({ userId: "me" }), { id: "emma", firstName: "Emma" });
    db.timeOff.findFirst.mockResolvedValue({ staffId: "emma", startDate: d("2026-12-24"), endDate: d("2026-12-26") });
    expect(await removeTimeOff("t1")).toEqual({ success: false, error: why });
    expect(db.timeOff.create).not.toHaveBeenCalled();
    expect(db.timeOff.delete).not.toHaveBeenCalled();
  });

  it("needs the Schedules module and sign-in", async () => {
    mockModuleOn.mockResolvedValueOnce(false);
    expect(await addTimeOff(input)).toEqual({ success: false, error: "Schedules is not enabled for this salon." });
    mockCheckAuth.mockResolvedValueOnce(null);
    expect(await addTimeOff(input)).toEqual({ success: false, error: "Unauthorized" });
  });
});

describe("getTimeOff and removeTimeOff", () => {
  it("lists time off from today on, for someone in your organization", async () => {
    db.timeOff.findMany.mockResolvedValue([{ id: "t1", startDate: d("2026-12-24"), endDate: d("2026-12-26"), reason: null, createdAt: new Date("2026-12-01T09:00:00Z"), createdBy: null }]);
    expect(await getTimeOff("emma")).toEqual({ success: true, data: [{ id: "t1", from: "2026-12-24", to: "2026-12-26", reason: null, addedBy: null, addedAt: "2026-12-01T09:00:00.000Z" }] });
    expect(db.timeOff.findMany.mock.calls[0][0].where).toMatchObject({ staffId: "emma", salon: { OR: expect.arrayContaining([{ id: "main" }]) }, endDate: { gte: d("2026-12-09") } });
    db.userSalon.findFirst.mockResolvedValueOnce(null);
    expect(await getTimeOff("stranger")).toEqual({ success: false, error: "Staff member not found" });
  });

  it("removes time off for someone working here, and nothing else", async () => {
    db.timeOff.findFirst.mockResolvedValue({ staffId: "emma", startDate: d("2026-12-24"), endDate: d("2026-12-26") });
    expect(await removeTimeOff("t1")).toEqual({ success: true, data: undefined });
    expect(db.timeOff.delete).toHaveBeenCalledWith({ where: { id: "t1" } });
    // Only time off recorded in your organization is looked up
    expect(db.timeOff.findFirst.mock.calls[0][0].where).toMatchObject({ id: "t1", salon: { OR: expect.arrayContaining([{ id: "main" }, { parentSalonId: "main" }]) } });
    expect(mockLogAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "TIME_OFF_REMOVED", details: { staffId: "emma", from: "2026-12-24", to: "2026-12-26" } }));
    db.userSalon.findFirst.mockResolvedValueOnce(null);
    expect(await removeTimeOff("t1")).toEqual({ success: false, error: "Time off not found" });
    mockModuleOn.mockResolvedValueOnce(false);
    expect(await removeTimeOff("t1")).toEqual({ success: false, error: "Schedules is not enabled for this salon." });
  });

  it("says who may add and remove", async () => {
    mockHasPermission.mockImplementation(async (_r: unknown, p: string) => p === "schedules:create");
    expect(await timeOffPermissions()).toEqual({ canAdd: true, canRemove: false });
    mockModuleOn.mockResolvedValue(false);
    expect(await timeOffPermissions()).toEqual({ canAdd: false, canRemove: false });
  });

  it("refuses the signed-out and a bad id, and reports a database failure without crashing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockCheckAuth.mockResolvedValue(null);
    expect(await getTimeOff("emma")).toEqual({ success: false, error: "Unauthorized" });
    expect(await removeTimeOff("t1")).toEqual({ success: false, error: "Unauthorized" });
    expect(await timeOffPermissions()).toEqual({ canAdd: false, canRemove: false });
    mockCheckAuth.mockResolvedValue({ userId: "me", role: "admin", roleId: "admin", salonId: "main", isSuperAdmin: false });
    expect(await removeTimeOff("")).toEqual({ success: false, error: "Invalid request" });
    db.timeOff.findMany.mockRejectedValueOnce(new Error("db down"));
    expect(await getTimeOff("emma")).toEqual({ success: false, error: "Failed to load time off" });
    db.timeOff.create.mockRejectedValueOnce(new Error("db down"));
    expect(await addTimeOff({ staffId: "emma", from: "2026-12-24", to: "2026-12-24" })).toEqual({ success: false, error: "Failed to add time off" });
    db.timeOff.findFirst.mockRejectedValueOnce(new Error("db down"));
    expect(await removeTimeOff("t1")).toEqual({ success: false, error: "Failed to remove time off" });
  });
});

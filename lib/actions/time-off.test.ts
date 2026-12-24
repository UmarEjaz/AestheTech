import { describe, it, expect, vi, beforeEach } from "vitest";

const { db, mockCheckAuth, mockHasPermission, mockLogAudit, mockModuleOn, mockLock, mockRefusal, mockPlacesLock } = vi.hoisted(() => ({
  mockLock: vi.fn(),
  mockPlacesLock: vi.fn(),
  mockRefusal: vi.fn(),
  mockCheckAuth: vi.fn(),
  mockHasPermission: vi.fn(),
  mockLogAudit: vi.fn(),
  mockModuleOn: vi.fn(),
  db: {
    userSalon: { findFirst: vi.fn() },
    settings: { findFirst: vi.fn() },
    timeOff: { findMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), create: vi.fn(), deleteMany: vi.fn(async () => ({ count: 1 })) },
    $transaction: vi.fn(),
    $executeRaw: vi.fn(async () => 1), // the person's account row, written with their time off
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
vi.mock("@/lib/branch-authority", () => ({
  loadOrg: vi.fn(async () => ({ rootId: "main", branches: [{ id: "main" }, { id: "north" }] })),
  lockStaffPlaces: (...a: unknown[]) => mockPlacesLock(...a),
}));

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
  db.userSalon.findFirst.mockResolvedValue({ id: "us1", roleDefinitionId: "admin", user: { firstName: "Emma" } }); // (also your own place here, unchanged)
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
    // Their account row is written with it: a booking being saved for them (which holds that row) finishes first or is checked again
    const [sql, id] = db.$executeRaw.mock.calls[0] as unknown as [TemplateStringsArray, string];
    expect([sql.join("?"), id]).toEqual(['UPDATE users SET "updatedAt" = now() WHERE id = ?', "emma"]);
    expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.timeOff.create.mock.invocationCallOrder[0]);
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
    expect(mockRefusal).toHaveBeenCalledWith(expect.objectContaining({ userId: "me" }), { id: "emma", firstName: "Emma" }, db);
    db.timeOff.findFirst.mockResolvedValue({ staffId: "emma", startDate: d("2026-12-24"), endDate: d("2026-12-26") });
    expect(await removeTimeOff("t1")).toEqual({ success: false, error: why });
    expect(db.timeOff.create).not.toHaveBeenCalled();
    expect(db.timeOff.deleteMany).not.toHaveBeenCalled();
  });

  it("needs the Schedules module and sign-in", async () => {
    mockModuleOn.mockResolvedValueOnce(false);
    expect(await addTimeOff(input)).toEqual({ success: false, error: "Schedules is not enabled for this salon." });
    mockCheckAuth.mockResolvedValueOnce(null);
    expect(await addTimeOff(input)).toEqual({ success: false, error: "You don't have permission to do this." });
  });
});

describe("getTimeOff and removeTimeOff", () => {
  it("lists time off from today on, for someone in your organization", async () => {
    db.timeOff.findMany.mockResolvedValue([{ id: "t1", startDate: d("2026-12-24"), endDate: d("2026-12-26"), reason: null, createdAt: new Date("2026-12-01T09:00:00Z"), createdBy: null }]);
    expect(await getTimeOff("emma")).toEqual({ success: true, data: { items: [{ id: "t1", from: "2026-12-24", to: "2026-12-26", reason: null, addedBy: null, addedAt: "2026-12-01T09:00:00.000Z" }], hasMore: false } });
    expect(db.timeOff.findMany.mock.calls[0][0].where).toMatchObject({ staffId: "emma", salon: { OR: expect.arrayContaining([{ id: "main" }]) }, endDate: { gte: d("2026-12-09") } });
    db.userSalon.findFirst.mockResolvedValueOnce(null);
    expect(await getTimeOff("stranger")).toEqual({ success: false, error: "Staff member not found" });
  });

  it("lists a page at a time: says when there's more, and goes on after the last one shown", async () => {
    const row = (i: number): object => ({ id: `t${String(i).padStart(3, "0")}`, startDate: d("2027-01-01"), endDate: d("2027-01-01"), reason: null, createdAt: new Date("2026-12-01T09:00:00Z"), createdBy: null });
    db.timeOff.findMany.mockResolvedValue(Array.from({ length: 21 }, (_, i) => row(i))); // one more than a page
    const first = await getTimeOff("emma");
    expect(first.success && first.data.items.length).toBe(20);
    expect(first.success && first.data.hasMore).toBe(true);
    expect(db.timeOff.findMany.mock.calls[0][0]).toMatchObject({ take: 21, orderBy: [{ startDate: "asc" }, { id: "asc" }] });
    db.timeOff.findMany.mockResolvedValue([row(21)]);
    const next = await getTimeOff("emma", { from: "2027-01-01", id: "t019" });
    expect(next.success && next.data).toMatchObject({ hasMore: false, items: [{ id: "t021" }] });
    expect(db.timeOff.findMany.mock.calls[1][0].where.OR).toEqual([{ startDate: { gt: d("2027-01-01") } }, { startDate: d("2027-01-01"), id: { gt: "t019" } }]);
    expect(await getTimeOff("emma", { from: "nope", id: "t1" })).toEqual({ success: false, error: "Invalid request" });
  });

  it("says it's removed, without a fault or a second audit row, when someone else removed it a moment before", async () => {
    db.timeOff.findFirst.mockResolvedValue({ staffId: "emma", startDate: d("2026-12-24"), endDate: d("2026-12-26") });
    db.timeOff.deleteMany.mockResolvedValueOnce({ count: 0 });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await removeTimeOff("t1")).toEqual({ success: true, data: undefined });
    expect(mockLogAudit).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
    errorLog.mockRestore();
  });

  it("removes time off for someone working here, and nothing else", async () => {
    db.timeOff.findFirst.mockResolvedValue({ staffId: "emma", startDate: d("2026-12-24"), endDate: d("2026-12-26") });
    expect(await removeTimeOff("t1")).toEqual({ success: true, data: undefined });
    expect(db.timeOff.deleteMany).toHaveBeenCalledWith({ where: { id: "t1" } });
    // Only time off recorded in your organization is looked up
    expect(db.timeOff.findFirst.mock.calls[0][0].where).toMatchObject({ id: "t1", salon: { OR: expect.arrayContaining([{ id: "main" }, { parentSalonId: "main" }]) } });
    expect(mockLogAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "TIME_OFF_REMOVED", details: { staffId: "emma", from: "2026-12-24", to: "2026-12-26" } }));
    db.userSalon.findFirst.mockResolvedValueOnce(null);
    expect(await removeTimeOff("t1")).toEqual({ success: false, error: "Time off not found" });
    mockModuleOn.mockResolvedValueOnce(false);
    expect(await removeTimeOff("t1")).toEqual({ success: false, error: "Schedules is not enabled for this salon." });
  });

  it("decides only once both people are held, inside the save, so a role changed and changed back meanwhile can't slip through", async () => {
    // The role read for the decision is the one at save time: lowered then restored before it is read, it refuses
    const why = "You can only make this change for someone with a lower role than yours.";
    mockRefusal.mockImplementation(async () => (mockPlacesLock.mock.calls.length >= 2 ? why : null)); // allowed only if asked before the hold
    expect(await addTimeOff({ staffId: "s1", from: "2099-01-05", to: "2099-01-06" })).toEqual({ success: false, error: why });
    expect(db.timeOff.create).not.toHaveBeenCalled();
    // Both held, in a fixed order (so two people changing each other's time off can't wait on each other forever),
    // before the shift lock, and the decision reads through the save
    expect(mockPlacesLock.mock.calls.map((c) => c[1])).toEqual(["me", "s1"]);
    expect(mockPlacesLock.mock.invocationCallOrder[1]).toBeLessThan(mockRefusal.mock.invocationCallOrder[0]);
    expect(mockRefusal).toHaveBeenCalledWith(expect.objectContaining({ userId: "me" }), { id: "s1", firstName: "Emma" }, db);
    mockPlacesLock.mockClear();
    db.timeOff.findFirst.mockResolvedValue({ staffId: "s1", startDate: new Date("2099-01-05"), endDate: new Date("2099-01-06") });
    expect(await removeTimeOff("t1")).toEqual({ success: false, error: why });
    expect(db.timeOff.deleteMany).not.toHaveBeenCalled();
  });

  it("adds or removes nothing when your own role here changed during the save (it may no longer allow Schedules changes)", async () => {
    db.userSalon.findFirst.mockImplementation(async ({ where }: { where: { userId: string } }) => (where.userId === "me" ? { roleDefinitionId: "r_custom" } : { id: "us1", user: { firstName: "Emma" } }));
    const why = "Your role or branch access changed while this was saving, so nothing was saved. Refresh the page and try again.";
    expect(await addTimeOff({ staffId: "s1", from: "2099-01-05", to: "2099-01-06" })).toEqual({ success: false, error: why });
    expect(db.timeOff.create).not.toHaveBeenCalled();
    db.timeOff.findFirst.mockResolvedValue({ staffId: "s1", startDate: new Date("2099-01-05"), endDate: new Date("2099-01-06") });
    expect(await removeTimeOff("t1")).toEqual({ success: false, error: why });
    expect(db.timeOff.deleteMany).not.toHaveBeenCalled();
  });

  it("adds or removes nothing when they were removed from this branch during the save (checked again while held)", async () => {
    db.userSalon.findFirst.mockResolvedValueOnce({ id: "us1", roleDefinitionId: "admin", user: { firstName: "Emma" } }).mockResolvedValueOnce({ roleDefinitionId: "admin" }).mockResolvedValueOnce(null); // here at first, gone when held
    expect(await addTimeOff({ staffId: "s1", from: "2099-01-05", to: "2099-01-06" })).toEqual({ success: false, error: "Staff member not found or inactive" });
    expect(db.timeOff.create).not.toHaveBeenCalled();
    db.timeOff.findFirst.mockResolvedValue({ staffId: "s1", startDate: new Date("2099-01-05"), endDate: new Date("2099-01-06") });
    db.userSalon.findFirst.mockResolvedValueOnce({ id: "us1", roleDefinitionId: "admin", user: { firstName: "Emma" } }).mockResolvedValueOnce({ roleDefinitionId: "admin" }).mockResolvedValueOnce(null);
    expect(await removeTimeOff("t1")).toEqual({ success: false, error: "Time off not found" });
    expect(db.timeOff.deleteMany).not.toHaveBeenCalled();
  });

  it("holds only the person for a super admin, who isn't judged by branch roles", async () => {
    mockCheckAuth.mockResolvedValue({ userId: "root", role: "owner", roleId: "", salonId: "main", isSuperAdmin: true });
    expect((await addTimeOff({ staffId: "s1", from: "2099-01-05", to: "2099-01-06" })).success).toBe(true);
    expect(mockPlacesLock.mock.calls.map((c) => c[1])).toEqual(["s1"]);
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
    expect(await getTimeOff("emma")).toEqual({ success: false, error: "You don't have permission to do this." });
    expect(await removeTimeOff("t1")).toEqual({ success: false, error: "You don't have permission to do this." });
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

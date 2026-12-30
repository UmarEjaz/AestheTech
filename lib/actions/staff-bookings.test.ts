import { describe, it, expect, vi, beforeEach } from "vitest";

const { db, mockCheckAuth, mockHasPermission, mockLogAudit } = vi.hoisted(() => ({
  mockCheckAuth: vi.fn(),
  mockHasPermission: vi.fn(),
  mockLogAudit: vi.fn(),
  db: {
    appointment: { count: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    userSalon: { findMany: vi.fn(), findFirst: vi.fn() },
    appointmentService: { updateMany: vi.fn() },
    schedule: { findMany: vi.fn() },
    timeOff: { findMany: vi.fn(async (): Promise<object[]> => []) },
    settings: { findFirst: vi.fn() },
    user: { findUnique: vi.fn() },
    $queryRaw: vi.fn(async () => [{ userId: "held" }]), // the person picked still works here (one row per person)
    $executeRaw: vi.fn(async () => 0), // their shifts and time off held
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: () => mockCheckAuth() }));
vi.mock("@/lib/permissions", () => ({ hasPermission: (...a: unknown[]) => mockHasPermission(...a) }));
const mockModuleOn = vi.fn(async (): Promise<boolean> => true);
vi.mock("@/lib/actions/modules", () => ({ isModuleEnabled: (...a: unknown[]) => mockModuleOn(...(a as [])) }));
vi.mock("@/lib/db-retry", () => ({ runSerializable: (fn: (tx: typeof db) => Promise<unknown>) => fn(db) }));
vi.mock("@/lib/redis", () => ({ invalidateDashboardCache: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("./audit", () => ({ logAudit: (...a: unknown[]) => mockLogAudit(...a) }));
vi.mock("@/lib/branch-authority", () => ({
  loadOrg: vi.fn(async () => ({ rootId: "main", branches: [{ id: "main", name: "Main", parentSalonId: null }, { id: "north", name: "North", parentSalonId: "main" }, { id: "south", name: "South", parentSalonId: "main" }] })),
  // The signed-in person works at Main and North, not South
  branchAuthorities: vi.fn(async (_a: unknown, _r: string, ids: string[]) => new Map(ids.map((id) => [id, { salonId: id, roleId: id === "south" ? null : "admin", orgOwner: false, superAdmin: false, manages: id !== "south" }]))),
}));

import { getUpcomingBookings, reassignBooking } from "./staff-bookings";
import type { Prisma } from "@prisma/client";
import { computeSegments, hasSegmentConflict, isOverlapConstraintError } from "@/lib/appointment-segments";

const AT = new Date("2027-01-05T10:00:00Z");
/** Sara's booking: a 30-minute Haircut by Sara, then a 30-minute Blow-dry by Liam. */
const row = (id: string): object => ({
  id,
  startTime: AT,
  client: { firstName: "Maria", lastName: "Garcia" },
  services: [
    { id: "s1", staffId: "sara", duration: 30, active: true, service: { name: "Haircut" } },
    { id: "s2", staffId: "liam", duration: 30, active: true, service: { name: "Blow-dry" } },
  ],
});
const person = (id: string, firstName: string): object => ({ user: { id, firstName, lastName: "Smith" } });

beforeEach((): void => {
  vi.clearAllMocks();
  mockCheckAuth.mockResolvedValue({ userId: "me", role: "admin", roleId: "admin", salonId: "main", isSuperAdmin: false });
  mockHasPermission.mockResolvedValue(false);
  db.appointment.count.mockResolvedValue(25);
  db.appointment.findMany.mockResolvedValue([row("a1")]);
  db.userSalon.findMany.mockResolvedValue([person("liam", "Liam"), person("zoe", "Zoe")]);
  db.schedule.findMany.mockResolvedValue([]); // no weekly hours set: nobody is limited
  db.settings.findFirst.mockResolvedValue({ timezone: "UTC" });
  db.user.findUnique.mockResolvedValue({ firstName: "Zoe", lastName: "Smith" });
});

describe("getUpcomingBookings", () => {
  const seesAppointments = (): void => void mockHasPermission.mockImplementation(async (_role: unknown, perm: string) => perm === "appointments:view");

  it("reads the first page, soonest first, with only their own services, and times as ISO", async () => {
    seesAppointments();
    const result = await getUpcomingBookings({ userId: "sara", salonId: "north", after: null });
    expect(mockHasPermission).toHaveBeenCalledWith(expect.anything(), "appointments:view", false, "north", "me"); // judged at that branch, by your role there
    expect(result).toEqual({
      success: true,
      data: { total: 25, hasMore: false, before: 0, reassignTo: null, timezone: "UTC", items: [{ id: "a1", startTime: "2027-01-05T10:00:00.000Z", clientName: "Maria Garcia", services: ["Haircut"], lineIds: ["s1"], busyIds: [], offIds: [] }] }, // her line, so a move takes exactly it
    });
    const args = db.appointment.findMany.mock.calls[0][0];
    expect(args).toMatchObject({ take: 11, orderBy: [{ startTime: "asc" }, { id: "asc" }] });
    expect(args.where).toMatchObject({ salonId: "north", services: { some: { staffId: "sara", active: true } } });
  });

  it("gives only how many there are to someone who can see staff but not appointments (no client names or times)", async () => {
    const result = await getUpcomingBookings({ userId: "sara", salonId: "north", after: null });
    expect(result).toEqual({ success: true, data: { total: 25, items: [], hasMore: false, before: 0, reassignTo: null, timezone: "UTC", countOnly: true } });
    expect(db.appointment.findMany).not.toHaveBeenCalled();
  });

  it("at your own branch too, without permission to see appointments: only how many", async () => {
    const result = await getUpcomingBookings({ userId: "sara", salonId: "main", after: null });
    expect(result.success && result.data).toMatchObject({ total: 25, items: [], countOnly: true });
    expect(db.appointment.findMany).not.toHaveBeenCalled();
    expect(mockHasPermission).toHaveBeenCalledWith("admin", "appointments:view", false, "main", "me"); // your role here
  });

  it("with Appointments switched off at that branch, only how many, even with permission to see appointments (as the Appointments page)", async () => {
    seesAppointments();
    mockModuleOn.mockResolvedValue(false);
    for (const salonId of ["main", "north"]) {
      const result = await getUpcomingBookings({ userId: "sara", salonId, after: null });
      expect(result.success && result.data).toMatchObject({ total: 25, items: [], countOnly: true });
    }
    expect(mockModuleOn.mock.calls).toEqual([["main", "appointments"], ["north", "appointments"]]);
    expect(db.appointment.findMany).not.toHaveBeenCalled();
    mockModuleOn.mockResolvedValue(true);
  });

  it("continues just after the last booking shown, and says when there are more", async () => {
    seesAppointments();
    db.appointment.findMany.mockResolvedValue(Array.from({ length: 11 }, (_, i) => row(`b${i}`)));
    const after = { startTime: "2027-01-04T09:00:00.000Z", id: "z9" };
    const result = await getUpcomingBookings({ userId: "sara", salonId: "north", after });
    expect(result.success && result.data.items).toHaveLength(10);
    expect(result.success && result.data.hasMore).toBe(true);
    const at = new Date(after.startTime);
    expect(db.appointment.findMany.mock.calls[0][0].where.AND[1]).toEqual({ OR: [{ startTime: { gt: at } }, { startTime: at, id: { gt: "z9" } }] });
    // How many still come before it is counted, not worked out from the page number (some may have been reassigned)
    expect(db.appointment.count.mock.calls[1][0].where.AND[1]).toEqual({ NOT: { OR: [{ startTime: { gt: at } }, { startTime: at, id: { gt: "z9" } }] } });
    expect(result.success && result.data.before).toBe(25);
  });

  it("at your own branch, with permission to change appointments, lists who could take each one and who is busy then", async () => {
    mockHasPermission.mockResolvedValue(true);
    // Zoe has a booking 10:15–10:45 (overlaps Sara's 10:00–10:30 Haircut); Liam is only busy at 10:30 (in this one)
    db.appointment.findMany
      .mockResolvedValueOnce([row("a1")])
      .mockResolvedValueOnce([
        { id: "a1", startTime: AT, services: [{ staffId: "sara", duration: 30 }, { staffId: "liam", duration: 30 }] }, // itself
        { id: "z1", startTime: new Date("2027-01-05T10:15:00Z"), services: [{ staffId: "zoe", duration: 30 }] },
      ]);
    const result = await getUpcomingBookings({ userId: "sara", salonId: "main", after: null });
    expect(result.success && result.data.reassignTo).toEqual([{ id: "liam", name: "Liam Smith" }, { id: "zoe", name: "Zoe Smith" }]);
    expect(result.success && result.data.items[0].busyIds).toEqual(["zoe"]);
    // Only ones overlapping Sara's slice are read; the page's other bookings aren't left out of the query
    const others = db.appointment.findMany.mock.calls[1][0].where;
    expect(others.id).toBeUndefined();
    expect(others.OR).toEqual([{ startTime: { lt: new Date("2027-01-05T10:30:00Z") }, endTime: { gt: AT } }]);
    expect(db.userSalon.findMany.mock.calls[0][0].where.userId).toEqual({ not: "sara" });
  });

  it("counts another booking on the same page: Liam, busy on one of Sara's bookings, is busy for her next one at that time", async () => {
    mockHasPermission.mockResolvedValue(true);
    const HALF_PAST = new Date(AT.getTime() + 1_800_000);
    // a1: Sara 10:00–10:30, then Liam 10:30–11:00. a2: Sara alone 10:30–11:00
    const a2 = { ...(row("a2") as object), startTime: HALF_PAST, services: [{ staffId: "sara", duration: 30, active: true, service: { name: "Nails" } }] };
    db.appointment.findMany
      .mockResolvedValueOnce([row("a1"), a2])
      .mockResolvedValueOnce([
        { id: "a1", startTime: AT, services: [{ staffId: "sara", duration: 30 }, { staffId: "liam", duration: 30 }] },
        { id: "a2", startTime: HALF_PAST, services: [{ staffId: "sara", duration: 30 }] },
      ]);
    const result = await getUpcomingBookings({ userId: "sara", salonId: "main", after: null });
    expect(result.success && result.data.items.map((i) => i.busyIds)).toEqual([[], ["liam"]]);
  });

  it("a branch you don't work at: only how many, no clients or times", async () => {
    const result = await getUpcomingBookings({ userId: "sara", salonId: "south", after: null });
    expect(result).toEqual({ success: true, data: { total: 25, items: [], hasMore: false, before: 0, reassignTo: null, timezone: "UTC", countOnly: true } });
    expect(db.appointment.findMany).not.toHaveBeenCalled();
  });

  it("offers no reassigning at another branch, even with permission", async () => {
    mockHasPermission.mockResolvedValue(true);
    const result = await getUpcomingBookings({ userId: "sara", salonId: "north", after: null });
    expect(result.success && result.data.reassignTo).toBeNull();
    expect(db.userSalon.findMany).not.toHaveBeenCalled();
  });

  it("doesn't read rows when there are none", async () => {
    seesAppointments();
    db.appointment.count.mockResolvedValue(0);
    const result = await getUpcomingBookings({ userId: "sara", salonId: "north", after: null });
    expect(result).toEqual({ success: true, data: { total: 0, hasMore: false, before: 0, reassignTo: null, timezone: "UTC", items: [] } });
    expect(db.appointment.findMany).not.toHaveBeenCalled();
  });

  it("can be limited to some days, in the salon's calendar (e.g. the days of some time off)", async () => {
    db.settings.findFirst.mockResolvedValue({ timezone: "Asia/Karachi" });
    await getUpcomingBookings({ userId: "sara", salonId: "north", after: null, within: { from: "2026-12-24", to: "2026-12-26" } });
    const where = db.appointment.count.mock.calls[0][0].where;
    // Karachi is UTC+5: 24 Dec starts at 23 Dec 19:00 UTC, and 27 Dec (the day after the last) at 26 Dec 19:00 UTC
    expect(where.AND[1]).toEqual({ startTime: { lt: new Date("2026-12-26T19:00:00Z") }, endTime: { gt: new Date("2026-12-23T19:00:00Z") } });
    expect(where.AND[0]).toMatchObject({ salonId: "north", services: { some: { staffId: "sara", active: true } } });
  });

  it("sends that branch's timezone, so another branch's bookings show in its own time", async () => {
    db.settings.findFirst.mockResolvedValue({ timezone: "Asia/Karachi" });
    db.appointment.count.mockResolvedValue(0);
    const result = await getUpcomingBookings({ userId: "sara", salonId: "north", after: null });
    expect(result.success && result.data.timezone).toBe("Asia/Karachi");
    expect(db.settings.findFirst.mock.calls[0][0].where).toEqual({ salonId: "north" });
  });

  it("refuses a branch outside your organization, a bad starting point, and no sign-in", async () => {
    expect(await getUpcomingBookings({ userId: "sara", salonId: "elsewhere", after: null })).toEqual({ success: false, error: "Branch is not in your organization" });
    expect(await getUpcomingBookings({ userId: "sara", salonId: "north", after: { startTime: "not a time", id: "a1" } })).toEqual({ success: false, error: "Invalid request" });
    mockCheckAuth.mockResolvedValue(null);
    expect(await getUpcomingBookings({ userId: "sara", salonId: "north", after: null })).toEqual({ success: false, error: "You don't have permission to do this." });
  });

  it("says so when the lookup fails", async () => {
    db.appointment.count.mockRejectedValue(new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await getUpcomingBookings({ userId: "sara", salonId: "north", after: null })).toEqual({ success: false, error: "Failed to load their bookings" });
  });
});

describe("reassignBooking", () => {
  const input = { appointmentId: "a1", fromStaffId: "sara", toStaffId: "zoe", seenStart: AT.toISOString(), seenLines: ["s1"] }; // as the list showed it
  beforeEach((): void => {
    db.appointment.findFirst.mockResolvedValue({
      startTime: AT,
      pastStaffIds: [],
      services: [{ id: "s1", staffId: "sara", duration: 30, active: true }, { id: "s2", staffId: "liam", duration: 30, active: true }],
    });
    db.userSalon.findFirst.mockResolvedValue({ isServiceProvider: true, user: { firstName: "Zoe", lastName: "Smith" } });
    db.appointment.findMany.mockResolvedValue([]); // no clashes
  });

  it("moves only their services to the new person, checked for clashes first, and logs it", async () => {
    expect(await reassignBooking(input)).toEqual({ success: true, data: { toName: "Zoe Smith" } });
    expect(db.appointmentService.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["s1"] }, staffId: "sara" }, data: { staffId: "zoe" } });
    expect(db.appointment.findFirst.mock.calls[0][0].where).toMatchObject({ id: "a1", salonId: "main", services: { some: { staffId: "sara", active: true } } });
    expect(db.userSalon.findFirst.mock.calls[0][0].where).toMatchObject({ userId: "zoe", salonId: "main", isActive: true });
    // Sara is remembered, so it can be given back to her
    expect(db.appointment.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { pastStaffIds: ["sara"] } });
    expect(mockLogAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "APPOINTMENT_REASSIGNED", salonId: "main", details: { fromStaffId: "sara", toStaffId: "zoe", services: 1 } }));
  });

  it("says so, and moves nothing, when the person picked was removed from the branch just before it saved", async () => {
    db.$queryRaw.mockResolvedValueOnce([]); // their place here is gone by the time it's held
    expect(await reassignBooking(input)).toEqual({ success: false, error: "The person you picked no longer works at this branch, so the list is being reloaded. Pick someone else once it shows." });
    expect(db.appointmentService.updateMany).not.toHaveBeenCalled();
  });

  it("moves nothing when their \"Takes bookings\" was switched off just before it saved, unless it's going back to them", async () => {
    db.userSalon.findFirst.mockResolvedValueOnce({ isServiceProvider: true, user: { firstName: "Zoe", lastName: "Smith" } }).mockResolvedValueOnce({ isServiceProvider: false });
    expect(await reassignBooking(input)).toEqual({ success: false, error: "Zoe Smith no longer takes bookings here, so the list is being reloaded. Pick someone else once it shows." });
    expect(db.appointmentService.updateMany).not.toHaveBeenCalled();
    expect(db.userSalon.findFirst.mock.calls[1][0].where).toMatchObject({ userId: "zoe", salonId: "main", isActive: true });
    // Going back to Zoe, who had it before: allowed even so
    db.appointment.findFirst.mockResolvedValue({ startTime: AT, pastStaffIds: ["zoe"], services: [{ id: "s1", staffId: "sara", duration: 30, active: true }, { id: "s2", staffId: "liam", duration: 30, active: true }] });
    db.userSalon.findFirst.mockResolvedValue({ isServiceProvider: false, user: { firstName: "Zoe", lastName: "Smith" } });
    expect(await reassignBooking(input)).toEqual({ success: true, data: { toName: "Zoe Smith" } });
  });

  it("moves nothing when a day off for the new person was saved just before it saved (checked again while held)", async () => {
    const dayOff = { staffId: "zoe", startDate: new Date("2027-01-05T00:00:00Z"), endDate: new Date("2027-01-05T00:00:00Z"), reason: "Holiday" };
    db.timeOff.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([dayOff]); // not off at the first check; off by the save
    expect(await reassignBooking(input)).toEqual({ success: false, error: "Zoe Smith is off on Tue 5 Jan." }); // not why: that's on their Time off
    expect(db.appointmentService.updateMany).not.toHaveBeenCalled();
    // Her place and her account are held first (saving time off writes the account), then her time off is read again
    const [sql] = db.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray];
    expect(sql.join("?")).toContain('JOIN users u ON u.id = us."userId"');
    expect(sql.join("?")).toContain('u."isActive" = true FOR SHARE');
    expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(db.timeOff.findMany.mock.invocationCallOrder[1]);
  });

  it("moves nothing when the booking was moved since the list showed it (e.g. out of the days off being covered)", async () => {
    expect(await reassignBooking({ ...input, seenStart: "2027-01-04T10:00:00.000Z" })).toEqual({ success: false, error: "This booking was changed by someone else, so the list is being reloaded. Try again once it shows." });
    expect(db.appointmentService.updateMany).not.toHaveBeenCalled();
    expect((await reassignBooking(input)).success).toBe(true); // as shown (same time, same services): moved
    // Same time, but its services were changed since: the lines the list showed aren't the ones there now
    db.appointmentService.updateMany.mockClear();
    expect(await reassignBooking({ ...input, seenLines: ["old-line"] })).toEqual({ success: false, error: "This booking was changed by someone else, so the list is being reloaded. Try again once it shows." });
    expect(db.appointmentService.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a request that doesn't say how the list showed the booking (nothing to check it against)", async () => {
    const { seenStart: _s, seenLines: _l, ...bare } = input;
    expect(await reassignBooking(bare as typeof input)).toEqual({ success: false, error: "Invalid request" });
    expect(db.appointmentService.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when the new person is already booked then", async () => {
    db.appointment.findMany.mockResolvedValue([{ startTime: new Date("2027-01-05T10:15:00Z"), services: [{ staffId: "zoe", duration: 30 }] }]);
    expect(await reassignBooking(input)).toEqual({ success: false, error: "Zoe Smith is already booked at that time." });
    expect(db.appointmentService.updateMany).not.toHaveBeenCalled();
  });

  it("counts a repeat booking's buffer as busy time, both its own and the new person's other booking's", async () => {
    // Sara's part is 10:00–10:30 with a buffer to 10:45; Zoe has another booking at 10:35
    db.appointment.findFirst.mockResolvedValue({ startTime: AT, pastStaffIds: [], services: [{ id: "s1", staffId: "sara", duration: 30, active: true, segmentEnd: new Date("2027-01-05T10:45:00Z") }] });
    db.appointment.findMany.mockResolvedValue([{ startTime: new Date("2027-01-05T10:35:00Z"), services: [{ staffId: "zoe", duration: 30 }] }]);
    expect(await reassignBooking(input)).toEqual({ success: false, error: "Zoe Smith is already booked at that time." });
    // ...and Zoe's 09:30 booking with a buffer to 10:05 clashes too
    db.appointment.findFirst.mockResolvedValue({ startTime: AT, pastStaffIds: [], services: [{ id: "s1", staffId: "sara", duration: 30, active: true }] });
    db.appointment.findMany.mockResolvedValue([{ startTime: new Date("2027-01-05T09:30:00Z"), services: [{ staffId: "zoe", duration: 30, segmentEnd: new Date("2027-01-05T10:05:00Z") }] }]);
    expect(await reassignBooking(input)).toEqual({ success: false, error: "Zoe Smith is already booked at that time." });
  });

  it("checks only the part being taken over, at every branch, and leaves a removed service with whoever did it", async () => {
    db.appointment.findFirst.mockResolvedValue({
      startTime: AT,
      pastStaffIds: [],
      services: [{ id: "s1", staffId: "sara", duration: 30, active: true }, { id: "s0", staffId: "sara", duration: 15, active: false }, { id: "s2", staffId: "liam", duration: 30, active: true }],
    });
    expect(await reassignBooking(input)).toEqual({ success: true, data: { toName: "Zoe Smith" } });
    expect(db.appointmentService.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["s1"] }, staffId: "sara" }, data: { staffId: "zoe" } });
    const clash = db.appointment.findMany.mock.calls.at(-1)![0].where;
    expect(clash.salon.OR).toEqual(expect.arrayContaining([{ id: "main" }, { parentSalonId: "main" }])); // every branch of the organization
    expect(clash.services).toEqual({ some: { staffId: { in: ["zoe"] } } });
  });

  it("gives it back to someone who had it, even if they no longer take new bookings, but no one else like that", async () => {
    db.userSalon.findFirst.mockResolvedValue({ isServiceProvider: false, user: { firstName: "Zoe", lastName: "Smith" } });
    expect(await reassignBooking(input)).toEqual({ success: false, error: "That staff member can't take bookings." });
    db.appointment.findFirst.mockResolvedValue({ startTime: AT, pastStaffIds: ["zoe"], services: [{ id: "s1", staffId: "sara", duration: 30, active: true }] });
    expect(await reassignBooking(input)).toEqual({ success: true, data: { toName: "Zoe Smith" } });
    expect(db.appointment.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { pastStaffIds: ["zoe", "sara"] } });
  });

  it("refuses a booking that has changed, someone who can't take bookings here, and nonsense", async () => {
    db.userSalon.findFirst.mockResolvedValueOnce(null);
    expect(await reassignBooking(input)).toEqual({ success: false, error: "That staff member can't take bookings." });
    db.appointment.findFirst.mockResolvedValueOnce(null);
    expect(await reassignBooking(input)).toEqual({ success: false, error: "This booking was changed by someone else, so the list is being reloaded. Try again once it shows." });
    expect(await reassignBooking({ ...input, toStaffId: "sara" })).toEqual({ success: false, error: "Invalid request" });
    mockCheckAuth.mockResolvedValue(null);
    expect(await reassignBooking(input)).toEqual({ success: false, error: "You don't have permission to do this." });
  });

  it("moves nothing when someone edited or reassigned it in the meantime", async () => {
    // (the first read is outside the save; the second is inside it)
    const first = { startTime: AT, pastStaffIds: [], services: [{ id: "s1", staffId: "sara", duration: 30, active: true }, { id: "s2", staffId: "liam", duration: 30, active: true }] };
    db.appointment.findFirst.mockResolvedValueOnce(first).mockResolvedValueOnce({ ...first, services: [{ id: "s1", staffId: "max" }, { id: "s2", staffId: "liam" }] });
    expect(await reassignBooking(input)).toEqual({ success: false, error: "This booking was changed by someone else, so the list is being reloaded. Try again once it shows." });
    // Cancelled or finished meanwhile: no longer an upcoming booking of hers, so the read inside the save finds nothing
    db.appointment.findFirst.mockResolvedValueOnce(first).mockResolvedValueOnce(null);
    expect(await reassignBooking(input)).toEqual({ success: false, error: "This booking was changed by someone else, so the list is being reloaded. Try again once it shows." });
    expect(db.appointment.findFirst.mock.calls.at(-1)![0].where).toMatchObject({ id: "a1", salonId: "main", services: { some: { staffId: "sara", active: true } } });
    db.appointment.findFirst.mockResolvedValueOnce(null);
    expect(await reassignBooking(input)).toEqual({ success: false, error: "This booking was changed by someone else, so the list is being reloaded. Try again once it shows." });
    expect(db.appointmentService.updateMany).not.toHaveBeenCalled();
  });

  it("moves nothing when a length or buffer changed in the meantime: the times checked would be out of date", async () => {
    const first = { startTime: AT, pastStaffIds: [], services: [{ id: "s1", staffId: "sara", duration: 30, active: true, segmentEnd: new Date("2027-01-05T11:00:00Z") }] };
    db.appointment.findFirst.mockResolvedValueOnce(first).mockResolvedValueOnce({ ...first, services: [{ ...first.services[0], segmentEnd: new Date("2027-01-05T10:30:00Z") }] });
    expect(await reassignBooking(input)).toEqual({ success: false, error: "This booking was changed by someone else, so the list is being reloaded. Try again once it shows." });
    db.appointment.findFirst.mockResolvedValueOnce(first).mockResolvedValueOnce({ ...first, services: [{ ...first.services[0], duration: 45 }] });
    expect(await reassignBooking(input)).toEqual({ success: false, error: "This booking was changed by someone else, so the list is being reloaded. Try again once it shows." });
    expect(db.appointmentService.updateMany).not.toHaveBeenCalled();
  });

  it("turns the database's double-booking guard into a clear message, and other failures into a general one", async () => {
    db.appointmentService.updateMany.mockRejectedValueOnce(new Error('violates exclusion constraint "no_provider_overlap"'));
    expect(await reassignBooking(input)).toEqual({ success: false, error: "That staff member is already booked at that time." });
    db.appointmentService.updateMany.mockRejectedValueOnce(new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await reassignBooking(input)).toEqual({ success: false, error: "Failed to reassign the booking" });
  });
});

describe("working hours when reassigning", () => {
  // AT is Tue 5 Jan 2027, 10:00 UTC. Zoe works Tuesdays 12:00–18:00 only; Liam has no hours set.
  const zoeAfternoons = [{ staffId: "zoe", dayOfWeek: 2, startTime: "12:00", endTime: "18:00", isAvailable: true }];

  it("marks who isn't working during their part of each booking", async () => {
    mockHasPermission.mockResolvedValue(true);
    db.appointment.findMany.mockResolvedValueOnce([row("a1")]).mockResolvedValueOnce([]);
    db.schedule.findMany.mockResolvedValue(zoeAfternoons);
    const result = await getUpcomingBookings({ userId: "sara", salonId: "main", after: null });
    expect(result.success && result.data.items[0].offIds).toEqual(["zoe"]);
  });

  it("lets a booking's buffer run past the end of someone's shift, but still counts it as busy", async () => {
    mockHasPermission.mockResolvedValue(true);
    const late = { ...row("a1") as object, startTime: new Date("2027-01-05T17:30:00Z"), services: [{ staffId: "sara", duration: 30, active: true, segmentEnd: new Date("2027-01-05T18:30:00Z"), service: { name: "Haircut" } }] };
    db.appointment.findMany.mockResolvedValueOnce([late]).mockResolvedValueOnce([]);
    db.schedule.findMany.mockResolvedValue(zoeAfternoons);
    const free = await getUpcomingBookings({ userId: "sara", salonId: "main", after: null });
    expect(free.success && free.data.items[0].offIds).toEqual([]); // the service ends 18:00, as Zoe's shift does
    // Zoe has a booking at 18:15, inside the buffer: busy
    db.appointment.findMany.mockResolvedValueOnce([late]).mockResolvedValueOnce([{ startTime: new Date("2027-01-05T18:15:00Z"), services: [{ staffId: "zoe", duration: 30 }] }]);
    const busy = await getUpcomingBookings({ userId: "sara", salonId: "main", after: null });
    expect(busy.success && busy.data.items[0].busyIds).toEqual(["zoe"]);
  });

  it("refuses someone who isn't working then, with their hours", async () => {
    db.appointment.findFirst.mockResolvedValue({ startTime: AT, pastStaffIds: [], services: [{ id: "s1", staffId: "sara", duration: 30, active: true }] });
    db.userSalon.findFirst.mockResolvedValue({ isServiceProvider: true, user: { firstName: "Zoe", lastName: "Smith" } });
    db.schedule.findMany.mockResolvedValue(zoeAfternoons);
    expect(await reassignBooking({ appointmentId: "a1", fromStaffId: "sara", toStaffId: "zoe", seenStart: AT.toISOString(), seenLines: ["s1"] })).toEqual({
      success: false,
      error: "Zoe Smith isn't working at that time (Zoe works 12:00 PM–6:00 PM on Tuesdays).",
    });
    expect(db.appointmentService.updateMany).not.toHaveBeenCalled();
  });
});

// ---- The shared busy check (lib/appointment-segments) that reassigning, and every booking path, relies on ----
// "Is this person busy?" looks at every branch of the organization: someone who works at two branches is busy at
// both, so a booking at one blocks the same time at the other.
const at = (hhmm: string): number => new Date(`2027-01-05T${hhmm}:00Z`).getTime();

function dbWith(rows: { startTime: Date; services: { staffId: string; duration: number }[] }[]): { db: Prisma.TransactionClient; findMany: ReturnType<typeof vi.fn> } {
  const findMany = vi.fn(async () => rows);
  return { db: { appointment: { findMany } } as unknown as Prisma.TransactionClient, findMany };
}

describe("hasSegmentConflict", () => {
  it("finds a clash with a booking at any branch of the organization, never another organization", async () => {
    const { db, findMany } = dbWith([{ startTime: new Date(at("10:00")), services: [{ staffId: "mike", duration: 60 }] }]);
    expect(await hasSegmentConflict(db, "main", computeSegments(at("10:30"), [{ staffId: "mike", duration: 30 }]))).toBe(true);
    const where = findMany.mock.calls[0][0].where;
    expect(where.salon.OR).toEqual(expect.arrayContaining([{ id: "main" }, { parentSalonId: "main" }, { branches: { some: { id: "main" } } }]));
    expect(where.salonId).toBeUndefined();
  });

  it("only counts the slice each person actually works, and ignores the booking being changed", async () => {
    const { db, findMany } = dbWith([{ startTime: new Date(at("10:00")), services: [{ staffId: "zoe", duration: 30 }, { staffId: "mike", duration: 30 }] }]);
    // Mike is busy 10:30–11:00 there, so 10:00–10:30 is free for him
    expect(await hasSegmentConflict(db, "main", computeSegments(at("10:00"), [{ staffId: "mike", duration: 30 }]), "a1")).toBe(false);
    expect(findMany.mock.calls[0][0].where.id).toEqual({ not: "a1" });
    expect(await hasSegmentConflict(db, "main", [])).toBe(false);
  });
});

describe("isOverlapConstraintError", () => {
  it("recognises only the double-booking rule", () => {
    expect(isOverlapConstraintError(new Error('violates exclusion constraint "no_provider_overlap"'))).toBe(true);
    expect(isOverlapConstraintError(new Error("payment_owner_required"))).toBe(false);
    expect(isOverlapConstraintError("no_provider_overlap")).toBe(false);
  });
});

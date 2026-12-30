import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Repeat bookings follow the same "who can be booked here" rule as single bookings: the person must work at
// this branch and take bookings here (verifyStaffProviders), for a new series, a change of staff, and extending.
const { db, mockVerify, mockWorks, mockHold, mockNow, mockSame, mockLines } = vi.hoisted(() => ({
  mockNow: vi.fn(async (): Promise<{ pastStaffIds: string[] | null; slices: object[]; lineIds: string[]; closed?: boolean; status?: string } | null> => ({ pastStaffIds: null, slices: [], lineIds: [] })), // a booking as it is inside its save
  mockSame: vi.fn((..._a: unknown[]): boolean => true), // ...unchanged since it was read
  mockLines: vi.fn((..._a: unknown[]): boolean => true), // ...its service lines too
  mockVerify: vi.fn(),
  mockHold: vi.fn(async () => undefined), // each date's save holds its provider's place at the branch
  mockWorks: Object.assign(vi.fn(async () => true), { why: vi.fn(async (): Promise<string | null> => null) }),
  db: {
    client: { findFirst: vi.fn() },
    service: { findFirst: vi.fn() },
    recurringAppointmentSeries: { findFirst: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), delete: vi.fn() },
    user: { findUnique: vi.fn() },
    userSalon: { count: vi.fn(async () => 1) }, // the series' own person can still be booked here
    recurringSeriesAuditLog: { create: vi.fn() },
    settings: { findFirst: vi.fn() },
    appointment: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []), update: vi.fn(), create: vi.fn(), deleteMany: vi.fn(), count: vi.fn(async () => 0) },
    // A callback runs against the same fake; a list of writes is all done together
    $transaction: vi.fn(async (fn: ((tx: unknown) => Promise<unknown>) | Promise<unknown>[]) => (Array.isArray(fn) ? Promise.all(fn) : fn(db))),
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/staff-providers", () => ({ verifyStaffProviders: (...a: unknown[]) => mockVerify(...a), holdStaffAtBranch: (...a: unknown[]) => mockHold(...(a as [])), bookingNow: (...a: unknown[]) => mockNow(...(a as [])), sameSlices: (...a: unknown[]) => mockSame(...(a as [])), sameLines: (...a: unknown[]) => mockLines(...(a as [])), StaffAway: class extends Error {}, StaffGone: class extends Error { constructor() { super("Someone on this booking no longer works at this branch. Refresh the page and pick someone else."); } } }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: vi.fn(async () => ({ userId: "me", role: "admin", roleId: "admin", salonId: "main", isSuperAdmin: false })) }));
vi.mock("@/lib/actions/settings", () => ({ getTimezone: vi.fn(async () => "UTC") }));
vi.mock("./branch", () => ({ getOrganizationSalonIds: vi.fn(async () => ["main"]) }));
vi.mock("@/lib/staff-hours", () => ({ worksCheckFor: vi.fn(() => mockWorks) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("./audit", () => ({ logAudit: vi.fn() }));

import { StaffGone } from "@/lib/staff-providers";
import { createRecurringSeries, extendSeries, getAlternativeSlots, previewRecurringConflicts, updateRecurringSeries, updateSeriesAppointments } from "./recurring-series";

const refused = { ok: false, error: "Staff member not found, inactive, or doesn't take bookings" };

beforeEach((): void => {
  vi.clearAllMocks();
  mockVerify.mockResolvedValue(refused);
  db.client.findFirst.mockResolvedValue({ isActive: true });
  db.service.findFirst.mockResolvedValue({ isActive: true, duration: 30, price: 20 });
  db.recurringAppointmentSeries.findFirst.mockResolvedValue({ id: "s1", staffId: "emma", isActive: true, isPaused: false, endType: "NEVER", appointments: [], exceptions: [], service: { duration: 30, price: 20 } });
});

describe("repeat bookings and who can be booked", () => {
  it("won't start a series with someone who can't take bookings here", async () => {
    const result = await createRecurringSeries({ clientId: "c1", serviceId: "sv1", staffId: "nora", pattern: "WEEKLY", timeOfDay: "10:00", dayOfWeek: 2, endType: "NEVER" } as Parameters<typeof createRecurringSeries>[0]);
    expect(result).toEqual({ success: false, error: refused.error });
    expect(mockVerify).toHaveBeenCalledWith(["nora"], "main");
    expect(db.recurringAppointmentSeries.create).not.toHaveBeenCalled();
  });

  it("won't move a series, or its coming bookings, to someone who can't take bookings here", async () => {
    expect(await updateRecurringSeries("s1", { staffId: "nora" })).toEqual({ success: false, error: refused.error });
    expect(db.recurringAppointmentSeries.update).not.toHaveBeenCalled();
    expect(await updateSeriesAppointments("s1", { staffId: "nora" })).toEqual({ success: false, error: refused.error });
    expect(mockVerify).toHaveBeenCalledTimes(2);
    // Even moving occurrences back to the series' own person checks that person still works here
    expect(await updateSeriesAppointments("s1", { staffId: "emma" })).toEqual({ success: false, error: refused.error });
    expect(mockVerify).toHaveBeenLastCalledWith(["emma"], "main");
  });

  it("changes the series' person only over the one it was read with: someone else's choice made meanwhile is kept", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    const changed = { success: false, error: "Someone else changed this series' staff member just now, so nothing was saved. Refresh the page and try again." };
    db.recurringAppointmentSeries.findFirst.mockResolvedValue({ id: "s1", staffId: "zoe", isActive: true, bufferMinutes: 0 }); // Zoe picked meanwhile
    expect(await updateRecurringSeries("s1", { staffId: "liam" }, "emma")).toEqual(changed); // read as Emma's
    expect(db.recurringAppointmentSeries.update).not.toHaveBeenCalled();
    // Changed between this read and the write: the write only lands over Zoe, so it changes nothing and says so
    const { Prisma } = await import("@prisma/client");
    db.recurringAppointmentSeries.update.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("not found", { code: "P2025", clientVersion: "x" }));
    expect(await updateRecurringSeries("s1", { staffId: "liam" })).toEqual(changed);
    expect(db.recurringAppointmentSeries.update.mock.calls[0][0].where).toEqual({ id: "s1", staffId: "zoe" });
    // Only the time changing, but checked against Emma: the write still lands only over Emma
    db.recurringAppointmentSeries.findFirst.mockResolvedValue({ id: "s1", staffId: "emma", isActive: true, bufferMinutes: 0, timeOfDay: "10:00" });
    db.recurringAppointmentSeries.update.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("not found", { code: "P2025", clientVersion: "x" }));
    expect(await updateRecurringSeries("s1", { timeOfDay: "15:00" }, "emma")).toEqual(changed);
    expect(db.recurringAppointmentSeries.update.mock.calls[1][0].where).toEqual({ id: "s1", staffId: "emma" });
  });

  it("when the person is found removed partway through extending, counts the dates already added and says so", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
    try {
      mockVerify.mockResolvedValue({ ok: true });
      db.recurringAppointmentSeries.findFirst.mockResolvedValue({
        id: "s1", salonId: "main", clientId: "c1", serviceId: "svc", staffId: "emma", notes: null, lockedPrice: 20, isActive: true, isPaused: false,
        pattern: "WEEKLY", timeOfDay: "10:00", dayOfWeek: 2, customWeeks: null, specificDays: [], nthWeek: null, endType: "AFTER_COUNT", endAfterCount: 10, endByDate: null,
        occurrencesCreated: 2, bufferMinutes: 0, appointments: [{ startTime: new Date("2027-01-05T10:00:00Z") }], exceptions: [], service: { duration: 30, price: 20 },
      });
      db.appointment.create.mockResolvedValue({});
      mockHold.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new StaffGone()); // the first new date saves, then Emma is gone
      expect(await extendSeries({ seriesId: "s1", additionalMonths: 2 })).toEqual({ success: false, error: "Someone on this booking no longer works at this branch. Refresh the page and pick someone else. 1 new date was added before that." });
      expect(db.recurringAppointmentSeries.update).toHaveBeenCalledWith({ where: { id: "s1" }, data: { occurrencesCreated: 3 } }); // 2 + the 1 added
      expect(db.recurringSeriesAuditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: "EXTENDED" }) })); // the date added is logged
    } finally {
      vi.useRealTimers();
    }
  });

  it("won't extend a series whose staff member no longer takes bookings here", async () => {
    expect(await extendSeries({ seriesId: "s1", additionalMonths: 3 })).toEqual({ success: false, error: "This series' staff member can no longer take bookings. Change the series' staff member first." });
    expect(mockVerify).toHaveBeenCalledWith(["emma"], "main");
  });
});

describe("a new series whose person can no longer be booked at the branch while it's being saved", () => {
  const input = { clientId: "c1", serviceId: "sv1", staffId: "emma", pattern: "WEEKLY", timeOfDay: "10:00", dayOfWeek: 2, startDate: new Date("2027-01-01T00:00:00Z"), endType: "AFTER_COUNT", endAfterCount: 4 };

  it("stops there, takes the series away when nothing was saved, and says so", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    db.recurringAppointmentSeries.create.mockResolvedValue({ id: "new" });
    mockHold.mockRejectedValueOnce(new (await import("@/lib/staff-providers")).StaffGone());
    const result = await createRecurringSeries(input as Parameters<typeof createRecurringSeries>[0]);
    expect(result).toEqual({ success: false, error: "The staff member can no longer be booked at this branch (removed from it, or their account switched off) while the series was being saved, so nothing was saved. Refresh the page and pick someone else." });
    expect(db.recurringAppointmentSeries.delete).toHaveBeenCalledWith({ where: { id: "new" } });
  });

  it("keeps the dates already saved (others may have edited them, or booked one with someone else), counted on the series", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    db.recurringAppointmentSeries.create.mockResolvedValue({ id: "new" });
    db.appointment.count.mockResolvedValueOnce(1); // the first date, saved before their account was switched off
    mockHold.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new (await import("@/lib/staff-providers")).StaffGone());
    const result = await createRecurringSeries(input as Parameters<typeof createRecurringSeries>[0]);
    expect(result).toEqual({ success: false, error: "The staff member can no longer be booked at this branch (removed from it, or their account switched off) while the series was being saved, so it stopped after 1 date, which was kept (any still with them can be given to someone else from their upcoming bookings). Refresh the page and pick someone else." });
    expect(db.appointment.create).toHaveBeenCalledTimes(1);
    expect(db.appointment.deleteMany).not.toHaveBeenCalled(); // nothing already saved is taken away
    expect(db.recurringAppointmentSeries.delete).not.toHaveBeenCalled();
    expect(db.recurringAppointmentSeries.update).toHaveBeenCalledWith({ where: { id: "new" }, data: { occurrencesCreated: 1 } }); // counted, so extending it stops at its limit
    // Kept, so logged as created and shown straight away
    expect(db.recurringSeriesAuditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ seriesId: "new", action: "CREATED", changes: expect.objectContaining({ appointmentsCreated: 1, stoppedEarly: true }) }) });
    expect((await import("next/cache")).revalidatePath).toHaveBeenCalledWith("/dashboard/appointments");
  });

  it("checks each date's service time against time off in the save, not its tidy-up buffer (which may run into the next day)", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    db.recurringAppointmentSeries.create.mockResolvedValue({ id: "new" });
    await createRecurringSeries({ ...input, bufferMinutes: 30, endAfterCount: 1 } as Parameters<typeof createRecurringSeries>[0]);
    const [, , , [slice]] = mockHold.mock.calls[0] as unknown as [unknown, unknown, unknown, { startMs: number; endMs: number }[]];
    expect(slice.endMs - slice.startMs).toBe(30 * 60_000); // the 30-minute service, without the 30-minute buffer
  });

  it("an alternative picked for a date lasts the service's own length (and buffer), whatever end was sent, and only the service time is checked", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    db.recurringAppointmentSeries.create.mockResolvedValue({ id: "new" });
    const alt = { date: new Date("2027-01-05T00:00:00Z"), startTime: new Date("2027-01-05T11:00:00Z"), endTime: new Date("2027-01-05T15:00:00Z"), staffId: "emma", staffName: "Emma Wilson" }; // sent as 4 hours
    await createRecurringSeries({ ...input, bufferMinutes: 30, endAfterCount: 1, selectedAlternatives: [{ originalDate: new Date("2027-01-05T10:00:00Z"), alternative: alt }] } as Parameters<typeof createRecurringSeries>[0]);
    const start = alt.startTime.getTime();
    expect(db.appointment.create).toHaveBeenCalledWith({ data: expect.objectContaining({ startTime: alt.startTime, endTime: new Date(start + 60 * 60_000) }) }); // 30-minute service + 30-minute buffer
    const [, , , [slice]] = mockHold.mock.calls[0] as unknown as [unknown, unknown, unknown, { startMs: number; endMs: number }[]];
    expect([slice.startMs, slice.endMs]).toEqual([start, start + 30 * 60_000]); // the service, not the buffer or the end sent
  });

  it("drops it too when the alternative for a date is the series' own person, who was removed", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    db.recurringAppointmentSeries.create.mockResolvedValue({ id: "new" });
    mockHold.mockRejectedValueOnce(new (await import("@/lib/staff-providers")).StaffGone());
    const alt = { date: new Date("2027-01-05T00:00:00Z"), startTime: new Date("2027-01-05T11:00:00Z"), endTime: new Date("2027-01-05T11:30:00Z"), staffId: "emma", staffName: "Emma Wilson" };
    const input = { clientId: "c1", serviceId: "sv1", staffId: "emma", pattern: "WEEKLY", timeOfDay: "10:00", dayOfWeek: 2, startDate: new Date("2027-01-01T00:00:00Z"), endType: "AFTER_COUNT", endAfterCount: 1, selectedAlternatives: [{ originalDate: new Date("2027-01-05T10:00:00Z"), alternative: alt }] };
    expect((await createRecurringSeries(input as Parameters<typeof createRecurringSeries>[0])).success).toBe(false);
    expect(db.recurringAppointmentSeries.delete).toHaveBeenCalledWith({ where: { id: "new" } });
  });

  it("when only the person picked as an alternative for one date was removed, skips just that date and keeps the rest", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    db.recurringAppointmentSeries.create.mockResolvedValue({ id: "new" });
    db.recurringAppointmentSeries.update.mockResolvedValue({});
    db.recurringAppointmentSeries.findUnique.mockResolvedValue({ id: "new" });
    mockHold.mockRejectedValueOnce(new (await import("@/lib/staff-providers")).StaffGone()); // the first date: Liam, the alternative
    const alt = { date: new Date("2027-01-05T00:00:00Z"), startTime: new Date("2027-01-05T11:00:00Z"), endTime: new Date("2027-01-05T11:30:00Z"), staffId: "liam", staffName: "Liam Brown" };
    const input = { clientId: "c1", serviceId: "sv1", staffId: "emma", pattern: "WEEKLY", timeOfDay: "10:00", dayOfWeek: 2, startDate: new Date("2027-01-01T00:00:00Z"), endType: "AFTER_COUNT", endAfterCount: 3, selectedAlternatives: [{ originalDate: new Date("2027-01-05T10:00:00Z"), alternative: alt }] };
    const result = await createRecurringSeries(input as Parameters<typeof createRecurringSeries>[0]);
    if (!result.success) throw new Error(result.error);
    expect(result.data.skippedDates).toEqual([{ date: "Jan 5, 2027", reason: "The staff member no longer works at this branch" }]);
    expect(result.data.createdCount).toBe(2);
    expect(db.recurringAppointmentSeries.delete).not.toHaveBeenCalled();
  });
});

describe("moving a series' coming bookings to someone else", () => {
  it("moves only the ones that change hands, remembering who had each, and leaves the rest unchecked", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    const at = new Date("2027-01-05T10:00:00Z");
    const appt = (id: string, staffId: string): object => ({ id, startTime: at, endTime: new Date(at.getTime() + 1_800_000), pastStaffIds: [], services: [{ staffId, duration: 30 }] });
    db.recurringAppointmentSeries.findFirst.mockResolvedValue({ id: "s1", staffId: "emma", isActive: true, bufferMinutes: 0, appointments: [appt("a1", "emma"), appt("a2", "liam")], exceptions: [], service: { duration: 30, price: 20 } });
    db.recurringAppointmentSeries.update.mockResolvedValue({});
    mockNow.mockResolvedValueOnce({ pastStaffIds: ["emma"], slices: [], lineIds: [] });
    expect((await updateSeriesAppointments("s1", { staffId: "liam" })).success).toBe(true);
    expect(db.appointment.update).toHaveBeenCalledTimes(1);
    expect(db.appointment.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: expect.objectContaining({ pastStaffIds: ["emma"] }) });
    expect(mockNow).toHaveBeenCalledWith(db, "a1", ["liam"]); // worked out inside the save, as the booking is then
    // Whether the new person is free is checked at every branch of the organization
    expect((db.appointment.findMany.mock.calls as unknown as [{ where: { salon: { OR: object[] } } }][])[0][0].where.salon.OR).toEqual(expect.arrayContaining([{ id: "main" }]));
  });

  it("moves no booking when the series itself is refused (the person stopped taking bookings between the two checks)", async () => {
    mockVerify.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce(refused); // fine at first, refused for the series
    const at = new Date("2027-01-05T10:00:00Z");
    db.recurringAppointmentSeries.findFirst.mockResolvedValue({ id: "s1", staffId: "emma", isActive: true, bufferMinutes: 0, appointments: [{ id: "a1", startTime: at, endTime: new Date(at.getTime() + 1_800_000), pastStaffIds: [], services: [{ staffId: "emma", duration: 30 }] }], exceptions: [], service: { duration: 30, price: 20 } });
    expect(await updateSeriesAppointments("s1", { staffId: "liam" })).toEqual({ success: false, error: refused.error });
    expect(db.appointment.update).not.toHaveBeenCalled();
  });

  it("a time change moves each booking's busy window too, checked for whoever is on that booking now", async () => {
    const at = new Date("2027-01-05T10:00:00Z");
    db.recurringAppointmentSeries.findFirst.mockResolvedValue({ id: "s1", staffId: "emma", isActive: true, bufferMinutes: 0, appointments: [{ id: "a2", startTime: at, endTime: new Date(at.getTime() + 1_800_000), pastStaffIds: ["emma"], services: [{ id: "l1", staffId: "liam", duration: 30 }] }], exceptions: [], service: { duration: 30, price: 20 } });
    db.recurringAppointmentSeries.update.mockResolvedValue({});
    db.settings.findFirst.mockResolvedValue({ timezone: "UTC" });
    expect((await updateSeriesAppointments("s1", { timeOfDay: "14:00" })).success).toBe(true);
    const start = new Date("2027-01-05T14:00:00Z");
    const end = new Date("2027-01-05T14:30:00Z");
    expect(db.appointment.update).toHaveBeenCalledWith({ where: { id: "a2" }, data: { startTime: start, endTime: end, services: { update: [{ where: { id: "l1" }, data: { segmentStart: start, segmentEnd: end } }] } } });
    // Liam has it now, so Liam (not the series' Emma) is the one checked at 14:00
    expect(mockWorks).toHaveBeenCalledWith("liam", start.getTime(), end.getTime());
  });

  it("counts someone busy only during their own part of another booking, not the whole of it", async () => {
    const at = new Date("2027-01-05T10:00:00Z");
    const occurrence = (): object => ({ id: "s1", staffId: "emma", isActive: true, bufferMinutes: 0, appointments: [{ id: "a2", startTime: at, endTime: new Date(at.getTime() + 1_800_000), pastStaffIds: [], services: [{ id: "l1", staffId: "liam", duration: 30 }] }], exceptions: [], service: { duration: 30, price: 20 } });
    db.recurringAppointmentSeries.findFirst.mockResolvedValue(occurrence());
    db.recurringAppointmentSeries.update.mockResolvedValue({});
    db.settings.findFirst.mockResolvedValue({ timezone: "UTC" });
    // Another booking 13:30–14:30: Liam does its first half only, so 14:00 is free for him
    const other = (first: string, second: string): never[] => [{ startTime: new Date("2027-01-05T13:30:00Z"), services: [{ staffId: first, duration: 30 }, { staffId: second, duration: 30 }] }] as never[];
    db.appointment.findMany.mockResolvedValueOnce(other("liam", "zoe"));
    expect(await updateSeriesAppointments("s1", { timeOfDay: "14:00" })).toMatchObject({ success: true, data: { skippedDueToConflict: [] } });
    // ...but when he does its second half, he's busy then
    db.appointment.findMany.mockResolvedValueOnce(other("zoe", "liam"));
    expect(await updateSeriesAppointments("s1", { timeOfDay: "14:00" })).toMatchObject({ success: true, data: { skippedDueToConflict: ["Jan 5, 2027"] } });
  });

  it("a booking with two parts keeps each part's own window when the time moves, and each person is checked for theirs", async () => {
    const at = new Date("2027-01-05T10:00:00Z");
    const t = (h: number, m = 0): Date => new Date(Date.UTC(2027, 0, 5, h, m));
    const services = [{ id: "p1", staffId: "emma", duration: 30, segmentStart: t(10), segmentEnd: t(10, 30) }, { id: "p2", staffId: "liam", duration: 30, segmentStart: t(10, 30), segmentEnd: t(11) }];
    db.recurringAppointmentSeries.findFirst.mockResolvedValue({ id: "s1", staffId: "emma", isActive: true, bufferMinutes: 0, appointments: [{ id: "a3", startTime: at, endTime: t(11), pastStaffIds: [], services }], exceptions: [], service: { duration: 30, price: 20 } });
    db.recurringAppointmentSeries.update.mockResolvedValue({});
    db.settings.findFirst.mockResolvedValue({ timezone: "UTC" });
    expect((await updateSeriesAppointments("s1", { timeOfDay: "14:00" })).success).toBe(true);
    expect(db.appointment.update.mock.calls[0][0].data).toMatchObject({ startTime: t(14), endTime: t(15) });
    expect(db.appointment.update.mock.calls[0][0].data.services).toEqual({ update: [
      { where: { id: "p1" }, data: { segmentStart: t(14), segmentEnd: t(14, 30) } },
      { where: { id: "p2" }, data: { segmentStart: t(14, 30), segmentEnd: t(15) } },
    ] });
    expect(mockWorks).toHaveBeenCalledWith("emma", t(14).getTime(), t(14, 30).getTime());
    expect(mockWorks).toHaveBeenCalledWith("liam", t(14, 30).getTime(), t(15).getTime());
  });

  it("skips a date the database refuses as a double-booking made meanwhile, and carries on", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    const at = (d: string): Date => new Date(`${d}T10:00:00Z`);
    const appt = (id: string, day: string): object => ({ id, startTime: at(day), endTime: new Date(at(day).getTime() + 1_800_000), pastStaffIds: [], services: [{ staffId: "emma", duration: 30 }] });
    db.recurringAppointmentSeries.findFirst.mockResolvedValue({ id: "s1", staffId: "emma", isActive: true, bufferMinutes: 0, appointments: [appt("a1", "2027-01-05"), appt("a2", "2027-01-12")], exceptions: [], service: { duration: 30, price: 20 } });
    db.recurringAppointmentSeries.update.mockResolvedValue({});
    db.appointment.update.mockRejectedValueOnce(new Error('violates exclusion constraint "no_provider_overlap"'));
    const result = await updateSeriesAppointments("s1", { staffId: "liam" });
    expect(result.success).toBe(true);
    expect(db.appointment.update).toHaveBeenCalledTimes(2); // the second date still moved
    expect(JSON.stringify(result)).toContain("Jan 5, 2027");
  });

  it("skips a date given to someone else since the series was read, rather than moving them to a time it never checked", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    const at = new Date("2027-01-05T10:00:00Z");
    db.recurringAppointmentSeries.findFirst.mockResolvedValue({ id: "s1", staffId: "emma", isActive: true, bufferMinutes: 0, appointments: [{ id: "a1", startTime: at, endTime: new Date(at.getTime() + 1_800_000), pastStaffIds: [], services: [{ id: "x1", staffId: "emma", duration: 30 }] }], exceptions: [], service: { duration: 30, price: 20 } });
    mockSame.mockReturnValueOnce(false); // read as Emma's; given to Liam meanwhile
    expect(await updateSeriesAppointments("s1", { timeOfDay: "15:00" })).toMatchObject({ success: true, data: { updatedCount: 0, skippedDueToConflict: ["Jan 5, 2027"] } });
    expect(db.appointment.update).not.toHaveBeenCalled();
    expect(mockSame.mock.calls[0][1]).toEqual([{ staffId: "emma", startMs: at.getTime(), endMs: at.getTime() + 1_800_000 }]); // against the date as the series read it
    // Its service lines replaced meanwhile (same person and time): skipped too, as the ones read are gone
    mockLines.mockReturnValueOnce(false);
    expect(await updateSeriesAppointments("s1", { timeOfDay: "15:00" })).toMatchObject({ success: true, data: { updatedCount: 0, skippedDueToConflict: ["Jan 5, 2027"] } });
    expect(mockLines).toHaveBeenCalledWith([], [expect.objectContaining({ id: "x1" })]); // the lines as it is now against the ones read
    // Cancelled, completed or marked a no-show meanwhile: skipped too, not moved
    for (const now of [{ closed: true, status: "CANCELLED" }, { closed: false, status: "NO_SHOW" }]) {
      mockNow.mockResolvedValueOnce({ pastStaffIds: null, slices: [], lineIds: [], ...now });
      expect(await updateSeriesAppointments("s1", { timeOfDay: "15:00" })).toMatchObject({ success: true, data: { updatedCount: 0, skippedDueToConflict: ["Jan 5, 2027"] } });
    }
    expect(db.appointment.update).not.toHaveBeenCalled();
    // Only the notes changing: saved even so (nobody is moved)
    mockSame.mockReturnValueOnce(false);
    expect(await updateSeriesAppointments("s1", { notes: "Bring photos" })).toMatchObject({ success: true, data: { updatedCount: 1 } });
    expect(db.appointment.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { notes: "Bring photos" } });
  });

  it("moving only the time holds the series' person too, and checks that new time against their time off inside the save", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    const at = new Date("2027-01-05T10:00:00Z");
    db.recurringAppointmentSeries.findFirst.mockResolvedValue({ id: "s1", staffId: "emma", isActive: true, bufferMinutes: 0, appointments: [{ id: "a1", startTime: at, endTime: new Date(at.getTime() + 1_800_000), pastStaffIds: [], services: [{ id: "x1", staffId: "emma", duration: 30 }] }], exceptions: [], service: { duration: 30, price: 20 } });
    await updateSeriesAppointments("s1", { timeOfDay: "15:00" });
    expect(mockHold).toHaveBeenCalledWith(expect.anything(), ["emma"], "main", [expect.objectContaining({ staffId: "emma", startMs: Date.parse("2027-01-05T15:00:00Z") })]);    // Her account switched off since: that date is skipped (nobody can be booked on it), not the whole edit stopped
    mockHold.mockRejectedValueOnce(new StaffGone());
    expect(await updateSeriesAppointments("s1", { timeOfDay: "15:00" })).toMatchObject({ success: true, data: { updatedCount: 0, skippedDueToConflict: ["Jan 5, 2027"] } });
  });

  it("says so, and moves nothing, when the person picked was removed from the branch while it was saving", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    const at = new Date("2027-01-05T10:00:00Z");
    db.recurringAppointmentSeries.findFirst.mockResolvedValue({ id: "s1", staffId: "emma", isActive: true, bufferMinutes: 0, appointments: [{ id: "a1", startTime: at, endTime: new Date(at.getTime() + 1_800_000), pastStaffIds: [], services: [{ staffId: "emma", duration: 30 }] }], exceptions: [], service: { duration: 30, price: 20 } });
    mockHold.mockRejectedValueOnce(new StaffGone());
    const result = await updateSeriesAppointments("s1", { staffId: "liam" });
    expect(result).toEqual({ success: false, error: "Someone on this booking no longer works at this branch. Refresh the page and pick someone else." });
    expect(mockHold).toHaveBeenCalledWith(expect.anything(), ["liam"], "main", [expect.objectContaining({ staffId: "liam" })]); // her date, checked again for Liam's time off
    // The series itself goes back to Emma, as its bookings stayed with her: only if it's still on Liam, our choice
    expect(db.recurringAppointmentSeries.updateMany).toHaveBeenLastCalledWith({ where: { id: "s1", staffId: "liam" }, data: { staffId: "emma" } });
    expect(mockHold).toHaveBeenLastCalledWith(expect.anything(), ["emma"], "main"); // Emma held while it's decided
    // ...but not back to someone who can't be booked here any more either
    db.recurringAppointmentSeries.updateMany.mockClear();
    db.userSalon.count.mockResolvedValueOnce(0);
    mockHold.mockRejectedValueOnce(new StaffGone()); // removed again, the same way
    expect(await updateSeriesAppointments("s1", { staffId: "liam" })).toEqual({ success: false, error: "Someone on this booking no longer works at this branch. Refresh the page and pick someone else. Pick someone else for the series too." }); // still on Liam: said
    expect(db.userSalon.count).toHaveBeenCalledWith({ where: expect.objectContaining({ userId: "emma", salonId: "main", isServiceProvider: true }) });
    expect(db.recurringAppointmentSeries.updateMany).not.toHaveBeenCalled();
    // ...nor when she's found removed while held: the series stays as it is, and it still says why
    db.recurringAppointmentSeries.updateMany.mockClear();
    mockHold.mockRejectedValueOnce(new StaffGone()).mockRejectedValueOnce(new StaffGone());
    expect((await updateSeriesAppointments("s1", { staffId: "liam" })).success).toBe(false);
    expect(db.recurringAppointmentSeries.updateMany).not.toHaveBeenCalled();
  });

  it("when the person picked is found removed partway, says how many bookings had already moved", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    const at = (d: string): Date => new Date(`${d}T10:00:00Z`);
    const appt = (id: string, day: string): object => ({ id, startTime: at(day), endTime: new Date(at(day).getTime() + 1_800_000), pastStaffIds: [], services: [{ staffId: "emma", duration: 30 }] });
    db.recurringAppointmentSeries.findFirst.mockResolvedValue({ id: "s1", staffId: "emma", isActive: true, bufferMinutes: 0, appointments: [appt("a1", "2027-01-05"), appt("a2", "2027-01-12")], exceptions: [], service: { duration: 30, price: 20 } });
    mockHold.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new StaffGone());
    expect(await updateSeriesAppointments("s1", { staffId: "liam" })).toEqual({ success: false, error: "Someone on this booking no longer works at this branch. Refresh the page and pick someone else. 1 booking was already changed." });
    // ...and that change is logged, and the pages showing it refreshed
    expect(db.recurringSeriesAuditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: "APPOINTMENTS_UPDATED" }) }));
    const { revalidatePath } = await import("next/cache");
    expect(revalidatePath).toHaveBeenCalledWith("/dashboard/appointments");
  });

  it("checks only the service against the new person's hours: a stored end may hold a buffer, or not (a booking moved on its own)", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    const t = (h: number, m = 0): Date => new Date(Date.UTC(2027, 0, 5, h, m));
    // A 60-minute service with a 30-minute buffer; a1 was moved on its own (no buffer stored), a2 keeps its buffer to 11:30
    const appt = (id: string, end: Date): object => ({ id, startTime: t(10), endTime: end, pastStaffIds: [], services: [{ id: `l_${id}`, staffId: "emma", duration: 60, segmentStart: t(10), segmentEnd: end }] });
    db.recurringAppointmentSeries.findFirst.mockResolvedValue({ id: "s1", staffId: "emma", isActive: true, bufferMinutes: 30, appointments: [appt("a1", t(11)), appt("a2", t(11, 30))], exceptions: [], service: { duration: 60, price: 20 } });
    db.recurringAppointmentSeries.update.mockResolvedValue({});
    expect((await updateSeriesAppointments("s1", { staffId: "liam" })).success).toBe(true);
    expect(mockWorks.mock.calls).toEqual([["liam", t(10).getTime(), t(11).getTime()], ["liam", t(10).getTime(), t(11).getTime()]]); // never cut to 10:30
    // ...while the buffer still counts as busy for clashes
    const ends = (db.appointment.findMany.mock.calls as unknown as [{ where: { startTime: { lt: Date } } }][]).map((c) => c[0].where.startTime?.lt?.getTime());
    expect(ends).toContain(t(11, 30).getTime());
  });
});

describe("repeat bookings on a day the person isn't working", () => {
  // Its dates are fixed, so "now" is too: a date already past would make no bookings at all
  beforeEach((): void => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T08:00:00Z"));
  });
  afterEach((): void => {
    vi.useRealTimers();
  });

  it("says why in the same words as a single booking: their name, and their time off or hours", async () => {
    db.user.findUnique.mockResolvedValue({ firstName: "Emma", lastName: "Wilson" });
    db.settings.findFirst.mockResolvedValue({ timezone: "UTC", businessHoursStart: "09:00", businessHoursEnd: "17:00" });
    mockWorks.mockResolvedValue(false);
    mockWorks.why.mockResolvedValue("Emma Wilson is off on Sat 12 Dec (Holiday).");
    const result = await previewRecurringConflicts({ clientId: "c1", serviceId: "sv1", staffId: "emma", pattern: "WEEKLY", timeOfDay: "10:00", dayOfWeek: 6, endType: "AFTER_COUNT", endAfterCount: 1, startDate: new Date("2026-12-12T00:00:00Z") } as Parameters<typeof previewRecurringConflicts>[0]);
    if (!result.success) throw new Error(result.error);
    expect(result.data.conflicts[0].reason).toBe("Emma Wilson is off on Sat 12 Dec (Holiday).");
  });

  it("when suggesting other times, a booking from the night before that runs into the day counts (by when it ends, buffer included)", async () => {
    vi.setSystemTime(new Date("2026-12-11T12:00:00Z")); // pinned: the dates are fixed
    db.settings.findFirst.mockResolvedValue({ timezone: "UTC", businessHoursStart: "00:00", businessHoursEnd: "17:00" });
    db.service.findFirst.mockResolvedValue({ duration: 30 });
    db.appointment.findMany.mockResolvedValue([]);
    await getAlternativeSlots({ staffId: "emma", date: new Date("2026-12-12T00:00:00Z"), serviceId: "sv1", preferredTime: "00:30" });
    const dayStart = new Date("2026-12-12T00:00:00Z");
    expect((db.appointment.findMany.mock.calls.at(-1) as unknown as [{ where: object }])[0].where).toMatchObject({
      startTime: { gte: new Date("2026-12-11T00:00:00Z"), lt: new Date("2026-12-13T00:00:00Z") },
      OR: [{ endTime: { gt: dayStart } }, { services: { some: { segmentEnd: { gt: dayStart } } } }],
    });
  });

  it("suggests a time whose buffer runs past closing, as long as the service itself ends by then", async () => {
    db.user.findUnique.mockResolvedValue({ firstName: "Emma", lastName: "Wilson" });
    db.settings.findFirst.mockResolvedValue({ timezone: "UTC", businessHoursStart: "09:00", businessHoursEnd: "17:00" });
    mockWorks.mockResolvedValueOnce(false).mockResolvedValue(true); // 16:00 is taken; the rest is free
    // A 30-minute service plus a 30-minute buffer: at 16:30 the service ends at 17:00 (closing) and the buffer after it
    const result = await previewRecurringConflicts({ clientId: "c1", serviceId: "sv1", staffId: "emma", pattern: "WEEKLY", timeOfDay: "16:00", dayOfWeek: 6, endType: "AFTER_COUNT", endAfterCount: 1, bufferMinutes: 30, startDate: new Date("2026-12-12T00:00:00Z") } as Parameters<typeof previewRecurringConflicts>[0]);
    if (!result.success) throw new Error(result.error);
    const times = result.data.conflicts[0].alternatives.map((a) => a.startTime.toISOString().slice(11, 16));
    expect(times).toContain("16:30");
    expect(times).not.toContain("17:00"); // the service itself would run past closing
  });
});

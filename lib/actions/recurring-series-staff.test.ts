import { describe, it, expect, vi, beforeEach } from "vitest";

// Repeat bookings follow the same "who can be booked here" rule as single bookings: the person must work at
// this branch and take bookings here (verifyStaffProviders), for a new series, a change of staff, and extending.
const { db, mockVerify, mockWorks } = vi.hoisted(() => ({
  mockVerify: vi.fn(),
  mockWorks: Object.assign(vi.fn(async () => true), { why: vi.fn(async (): Promise<string | null> => null) }),
  db: {
    client: { findFirst: vi.fn() },
    service: { findFirst: vi.fn() },
    recurringAppointmentSeries: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    user: { findUnique: vi.fn() },
    recurringSeriesAuditLog: { create: vi.fn() },
    settings: { findFirst: vi.fn() },
    appointment: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []), update: vi.fn() },
  },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/staff-providers", () => ({ verifyStaffProviders: (...a: unknown[]) => mockVerify(...a) }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: vi.fn(async () => ({ userId: "me", role: "admin", roleId: "admin", salonId: "main", isSuperAdmin: false })) }));
vi.mock("@/lib/actions/settings", () => ({ getTimezone: vi.fn(async () => "UTC") }));
vi.mock("./branch", () => ({ getOrganizationSalonIds: vi.fn(async () => ["main"]) }));
vi.mock("@/lib/staff-hours", () => ({ worksCheckFor: vi.fn(() => mockWorks) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("./audit", () => ({ logAudit: vi.fn() }));

import { createRecurringSeries, extendSeries, previewRecurringConflicts, updateRecurringSeries, updateSeriesAppointments } from "./recurring-series";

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

  it("won't extend a series whose staff member no longer takes bookings here", async () => {
    expect(await extendSeries({ seriesId: "s1", additionalMonths: 3 })).toEqual({ success: false, error: "This series' staff member can no longer take bookings. Change the series' staff member first." });
    expect(mockVerify).toHaveBeenCalledWith(["emma"], "main");
  });
});

describe("moving a series' coming bookings to someone else", () => {
  it("moves only the ones that change hands, remembering who had each, and leaves the rest unchecked", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    const at = new Date("2027-01-05T10:00:00Z");
    const appt = (id: string, staffId: string): object => ({ id, startTime: at, endTime: new Date(at.getTime() + 1_800_000), pastStaffIds: [], services: [{ staffId }] });
    db.recurringAppointmentSeries.findFirst.mockResolvedValue({ id: "s1", staffId: "emma", isActive: true, bufferMinutes: 0, appointments: [appt("a1", "emma"), appt("a2", "liam")], exceptions: [], service: { duration: 30, price: 20 } });
    db.recurringAppointmentSeries.update.mockResolvedValue({});
    expect((await updateSeriesAppointments("s1", { staffId: "liam" })).success).toBe(true);
    expect(db.appointment.update).toHaveBeenCalledTimes(1);
    expect(db.appointment.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: expect.objectContaining({ pastStaffIds: ["emma"] }) });
    // Whether the new person is free is checked at every branch of the organization
    expect((db.appointment.findFirst.mock.calls as unknown as [{ where: { salon: { OR: object[] } } }][])[0][0].where.salon.OR).toEqual(expect.arrayContaining([{ id: "main" }]));
  });

  it("a time change moves each booking's busy window too, checked for whoever is on that booking now", async () => {
    const at = new Date("2027-01-05T10:00:00Z");
    db.recurringAppointmentSeries.findFirst.mockResolvedValue({ id: "s1", staffId: "emma", isActive: true, bufferMinutes: 0, appointments: [{ id: "a2", startTime: at, endTime: new Date(at.getTime() + 1_800_000), pastStaffIds: ["emma"], services: [{ staffId: "liam" }] }], exceptions: [], service: { duration: 30, price: 20 } });
    db.recurringAppointmentSeries.update.mockResolvedValue({});
    db.settings.findFirst.mockResolvedValue({ timezone: "UTC" });
    expect((await updateSeriesAppointments("s1", { timeOfDay: "14:00" })).success).toBe(true);
    const start = new Date("2027-01-05T14:00:00Z");
    const end = new Date("2027-01-05T14:30:00Z");
    expect(db.appointment.update).toHaveBeenCalledWith({ where: { id: "a2" }, data: { startTime: start, endTime: end, services: { updateMany: { where: {}, data: { segmentStart: start, segmentEnd: end } } } } });
    // Liam has it now, so Liam (not the series' Emma) is the one checked at 14:00
    expect(mockWorks).toHaveBeenCalledWith("liam", start.getTime(), end.getTime());
  });

  it("skips a date the database refuses as a double-booking made meanwhile, and carries on", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    const at = (d: string): Date => new Date(`${d}T10:00:00Z`);
    const appt = (id: string, day: string): object => ({ id, startTime: at(day), endTime: new Date(at(day).getTime() + 1_800_000), pastStaffIds: [], services: [{ staffId: "emma" }] });
    db.recurringAppointmentSeries.findFirst.mockResolvedValue({ id: "s1", staffId: "emma", isActive: true, bufferMinutes: 0, appointments: [appt("a1", "2027-01-05"), appt("a2", "2027-01-12")], exceptions: [], service: { duration: 30, price: 20 } });
    db.recurringAppointmentSeries.update.mockResolvedValue({});
    db.appointment.update.mockRejectedValueOnce(new Error('violates exclusion constraint "no_provider_overlap"'));
    const result = await updateSeriesAppointments("s1", { staffId: "liam" });
    expect(result.success).toBe(true);
    expect(db.appointment.update).toHaveBeenCalledTimes(2); // the second date still moved
    expect(JSON.stringify(result)).toContain("Jan 5, 2027");
  });
});

describe("repeat bookings on a day the person isn't working", () => {
  it("says why in the same words as a single booking: their name, and their time off or hours", async () => {
    db.user.findUnique.mockResolvedValue({ firstName: "Emma", lastName: "Wilson" });
    db.settings.findFirst.mockResolvedValue({ timezone: "UTC", businessHoursStart: "09:00", businessHoursEnd: "17:00" });
    mockWorks.mockResolvedValue(false);
    mockWorks.why.mockResolvedValue("Emma Wilson is off on Sat 12 Dec (Holiday).");
    const result = await previewRecurringConflicts({ clientId: "c1", serviceId: "sv1", staffId: "emma", pattern: "WEEKLY", timeOfDay: "10:00", dayOfWeek: 6, endType: "AFTER_COUNT", endAfterCount: 1, startDate: new Date("2026-12-12T00:00:00Z") } as Parameters<typeof previewRecurringConflicts>[0]);
    if (!result.success) throw new Error(result.error);
    expect(result.data.conflicts[0].reason).toBe("Emma Wilson is off on Sat 12 Dec (Holiday).");
  });
});

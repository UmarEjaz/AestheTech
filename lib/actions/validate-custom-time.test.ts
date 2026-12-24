import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { formatInTz } from "@/lib/utils/timezone";

// ---- Fakes for the server-action's dependencies (no real DB / auth / redis) ----
const mockCheckAuth = vi.fn();
const mockGetSettings = vi.fn();
const mockServiceFindMany = vi.fn();
const mockAppointmentFindMany = vi.fn();
const mockUserSalonFindMany = vi.fn();
const mockScheduleFindMany = vi.fn();
const mockTimeOffFindMany = vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []);

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: (...a: unknown[]) => mockCheckAuth(...a) }));
vi.mock("@/lib/permissions", () => ({ hasPermission: vi.fn() }));
vi.mock("./settings", () => ({ getSettings: (...a: unknown[]) => mockGetSettings(...a) }));
vi.mock("./branch", () => ({ getOrganizationSalonIds: vi.fn(async () => ["salon_1"]) }));
vi.mock("./audit", () => ({ logAudit: vi.fn() }));
vi.mock("@/lib/redis", () => ({ invalidateDashboardCache: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/db-retry", () => ({ runSerializable: vi.fn() }));
vi.mock("@/lib/payment-guards", () => ({ assertPaymentOwner: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    service: { findMany: (...a: unknown[]) => mockServiceFindMany(...a) },
    appointment: { findMany: (...a: unknown[]) => mockAppointmentFindMany(...a), findFirst: vi.fn(async () => ({ startTime: new Date(0), pastStaffIds: [], services: [{ staffId: "stf_1", duration: 30 }] })) },
    userSalon: { findMany: (...a: unknown[]) => mockUserSalonFindMany(...a) },
    schedule: { findMany: (...a: unknown[]) => mockScheduleFindMany(...a) },
    timeOff: { findMany: (...a: unknown[]) => mockTimeOffFindMany(...a) },
    user: { findUnique: vi.fn(async () => ({ firstName: "Emma", lastName: "Wilson" })) },
  },
}));

import { prisma } from "@/lib/prisma";
import { getAppointmentsForCalendar, getAvailableSlots, getLaneTimeOff, validateCustomTime } from "./appointment";

// Karachi is UTC+5 with no DST — 09:00 local = 04:00 UTC.
const TZ = "Asia/Karachi";
// A future date (so "past" checks don't interfere) at a chosen local hour.
const at = (localHour: number, localMin = 0): Date => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 30);
  // localHour Karachi = (localHour - 5) UTC
  d.setUTCHours(localHour - 5, localMin, 0, 0);
  return d;
};

const oneService = [{ serviceId: "svc_1", staffId: "stf_1" }];
// Two services run back-to-back for DIFFERENT providers: svc_1 (30 min, stf_1) then svc_2 (45 min, stf_2).
const twoServices = [
  { serviceId: "svc_1", staffId: "stf_1" },
  { serviceId: "svc_2", staffId: "stf_2" },
];

beforeEach(() => {
  // Freeze the clock so `at()` (which builds dates off "now") and the action's own now-checks are
  // deterministic regardless of when the suite runs.
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
  vi.clearAllMocks();
  mockCheckAuth.mockResolvedValue({ salonId: "salon_1", userId: "u1" });
  mockScheduleFindMany.mockResolvedValue([]); // no weekly hours set: nobody is limited
  mockGetSettings.mockResolvedValue({
    success: true,
    data: {
      businessHoursStart: "09:00",
      businessHoursEnd: "19:00",
      timezone: TZ,
      appointmentInterval: 30,
    },
  });
  mockServiceFindMany.mockResolvedValue([{ id: "svc_1", duration: 30, isActive: true }]);
  mockAppointmentFindMany.mockResolvedValue([]); // no existing bookings by default
  // Both fixture staff are valid active providers by default (verifyStaffProviders).
  mockUserSalonFindMany.mockResolvedValue([{ userId: "stf_1" }, { userId: "stf_2" }]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("validateCustomTime", () => {
  it("refuses when not signed in", async () => {
    mockCheckAuth.mockResolvedValue(null);
    const res = await validateCustomTime({ assignments: oneService, startTime: at(10) });
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error).toBe("You don't have permission to do this.");
  });

  it("accepts a valid in-hours, conflict-free time", async () => {
    const res = await validateCustomTime({ assignments: oneService, startTime: at(10) });
    expect(res.success).toBe(true);
    if (res.success) expect(res.data.ok).toBe(true);
  });

  it("rejects a time that has already passed and suggests the next free slot from now", async () => {
    // Frozen now = 2026-06-15T12:00:00Z (17:00 Karachi). Earlier the same day is in the past; the
    // next free slot is the current time rounded onto the grid (17:00).
    const res = await validateCustomTime({
      assignments: oneService,
      startTime: new Date("2026-06-15T06:00:00Z"), // 11:00 Karachi, before "now"
    });
    if (!res.success) throw new Error(res.error);
    expect(res.data.ok).toBe(false);
    if (res.data.ok) return;
    expect(res.data.reason).toBe("past");
    expect(res.data.suggestionHHMM).toBe("17:00");
    expect(res.data.suggestionLabel).toBe("5 PM");
  });

  it("rejects a time before opening and suggests the first open slot", async () => {
    const res = await validateCustomTime({ assignments: oneService, startTime: at(8) });
    if (!res.success) throw new Error(res.error);
    expect(res.data.ok).toBe(false);
    if (res.data.ok) return;
    expect(res.data.reason).toBe("outside-hours");
    expect(res.data.suggestionLabel).toBe("9 AM");
    expect(res.data.openLabel).toBe("9:00 AM");
    expect(res.data.closeLabel).toBe("7:00 PM");
  });

  it("rejects a time whose end runs past closing", async () => {
    // 6:45 PM start + 30 min = 7:15 PM, past the 7 PM close.
    const res = await validateCustomTime({ assignments: oneService, startTime: at(18, 45) });
    if (!res.success) throw new Error(res.error);
    expect(res.data.ok).toBe(false);
    if (res.data.ok) return;
    expect(res.data.reason).toBe("outside-hours");
    expect(res.data.openLabel).toBe("9:00 AM");
    expect(res.data.closeLabel).toBe("7:00 PM");
  });

  it("rejects a time that overlaps an existing booking and suggests the next free slot", async () => {
    // Existing 10:00–10:30 booking for the same staff.
    mockAppointmentFindMany.mockResolvedValue([
      {
        startTime: at(10),
        services: [{ staffId: "stf_1", duration: 30 }],
      },
    ]);
    const res = await validateCustomTime({ assignments: oneService, startTime: at(10) });
    if (!res.success) throw new Error(res.error);
    expect(res.data.ok).toBe(false);
    if (res.data.ok) return;
    expect(res.data.reason).toBe("conflict");
    // 10:00 is taken, so the next 30-min slot is 10:30.
    expect(res.data.suggestionLabel).toBe("10:30 AM");
    // Bookings at every branch of the organization count: busy at another branch is busy
    expect(mockAppointmentFindMany.mock.calls[0][0].where.salon.OR).toEqual(expect.arrayContaining([{ id: "salon_1" }, { parentSalonId: "salon_1" }]));
  });

  it("rolls the suggestion to the next open day when the requested day is full", async () => {
    const start = at(10);
    // The whole requested day (09:00–19:00 = 10h) is blocked for our staff, so no same-day slot fits.
    mockAppointmentFindMany
      .mockResolvedValueOnce([{ startTime: at(9), services: [{ staffId: "stf_1", duration: 600 }] }]) // same-day query
      .mockResolvedValueOnce([]); // future-day query: later days are free
    const res = await validateCustomTime({ assignments: oneService, startTime: start });
    if (!res.success) throw new Error(res.error);
    expect(res.data.ok).toBe(false);
    if (res.data.ok) return;
    expect(res.data.reason).toBe("conflict");
    // Next free slot is the following day's opening time.
    expect(res.data.suggestionHHMM).toBe("09:00");
    const nextDay = new Date(start.getTime() + 24 * 60 * 60 * 1000);
    const expectedISO = formatInTz(nextDay, "yyyy-MM-dd", TZ);
    expect(res.data.suggestionDateISO).toBe(expectedISO);
    // Since it's a different day, the label names the day (not a bare "9 AM").
    expect(res.data.suggestionLabel).not.toBe("9 AM");
  });

  it("keeps the suggestion on the requested day (no date name) when that day has room", async () => {
    const res = await validateCustomTime({ assignments: oneService, startTime: at(8) });
    if (!res.success) throw new Error(res.error);
    expect(res.data.ok).toBe(false);
    if (res.data.ok) return;
    const sameDayISO = formatInTz(at(8), "yyyy-MM-dd", TZ);
    expect(res.data.suggestionDateISO).toBe(sameDayISO);
    expect(res.data.suggestionLabel).toBe("9 AM");
  });

  it("does not clash with a booking for a DIFFERENT staff member", async () => {
    mockAppointmentFindMany.mockResolvedValue([
      { startTime: at(10), services: [{ staffId: "someone_else", duration: 30 }] },
    ]);
    // findMany is filtered by staff in real life; here it returns an unrelated staff row, and the
    // segment overlap check must ignore it.
    const res = await validateCustomTime({ assignments: oneService, startTime: at(10) });
    if (!res.success) throw new Error(res.error);
    expect(res.data.ok).toBe(true);
  });

  it("excludes the edited appointment from its own conflict check", async () => {
    // Edit mode must pass excludeAppointmentId into the Prisma query so an appointment never
    // conflicts with itself. Assert the emitted `where` filters it out.
    await validateCustomTime({
      assignments: oneService,
      startTime: at(10),
      excludeAppointmentId: "apt_self",
    });
    expect(mockAppointmentFindMany.mock.calls[0][0].where.id).toEqual({ not: "apt_self" });
    // ...and whoever is on it (or had it) may stay, even if they've stopped taking new bookings
    expect(mockUserSalonFindMany.mock.calls[0][0].where.OR[1]).toMatchObject({ isActive: true, userId: { in: ["stf_1"] } });
  });

  it("detects a conflict on a LATER segment of a multi-service booking", async () => {
    // Non-30 interval also exercises the interval clamp.
    mockGetSettings.mockResolvedValue({
      success: true,
      data: { businessHoursStart: "09:00", businessHoursEnd: "19:00", timezone: TZ, appointmentInterval: 15 },
    });
    mockServiceFindMany.mockResolvedValue([
      { id: "svc_1", duration: 30, isActive: true },
      { id: "svc_2", duration: 45, isActive: true },
    ]);
    // svc_1 (stf_1) runs 10:00–10:30, svc_2 (stf_2) runs 10:30–11:15. An existing stf_2 booking at
    // 10:45–11:15 overlaps ONLY the second segment — the first provider's slice is free.
    mockAppointmentFindMany.mockResolvedValue([
      { startTime: at(10, 45), services: [{ staffId: "stf_2", duration: 30 }] },
    ]);
    const res = await validateCustomTime({ assignments: twoServices, startTime: at(10) });
    if (!res.success) throw new Error(res.error);
    expect(res.data.ok).toBe(false);
    if (res.data.ok) return;
    expect(res.data.reason).toBe("conflict");
  });

  it("rejects a service that is switched off (inactive)", async () => {
    mockServiceFindMany.mockResolvedValue([{ id: "svc_1", duration: 30, isActive: false }]);
    const res = await validateCustomTime({ assignments: oneService, startTime: at(10) });
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error).toBe("A selected service is not available");
  });

  it("rejects an unknown service", async () => {
    mockServiceFindMany.mockResolvedValue([]); // service id not found
    const res = await validateCustomTime({ assignments: oneService, startTime: at(10) });
    expect(res.success).toBe(false);
    // resolveServices distinguishes missing ("not found") from switched-off ("not available").
    if (!res.success) expect(res.error).toBe("A selected service was not found");
  });

  it("returns an error when stored business hours are malformed (no 09:00–19:00 default)", async () => {
    // Settings load fine but a stored value is garbage — must NOT silently fall back to 9-to-7, which
    // would report out-of-hours times as bookable.
    mockGetSettings.mockResolvedValue({
      success: true,
      data: { businessHoursStart: "nonsense", businessHoursEnd: "19:00", timezone: TZ, appointmentInterval: 30 },
    });
    const res = await validateCustomTime({ assignments: oneService, startTime: at(10) });
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error).toBe("Salon business hours are not configured correctly");
  });

  it("returns an error (not a UTC fallback) when settings fail to load", async () => {
    // A failed settings read must NOT silently fall back to 09:00–19:00 UTC — that would report times
    // outside the salon's real hours as bookable. buildBookingContext returns a failure instead.
    mockGetSettings.mockResolvedValue({ success: false, error: "db down" });
    const res = await validateCustomTime({ assignments: oneService, startTime: at(10) });
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error).toBe("Couldn't load salon settings");
  });

  it("rejects a staff member who is not a valid provider in this branch", async () => {
    mockUserSalonFindMany.mockResolvedValue([]); // no matching active provider
    const res = await validateCustomTime({ assignments: oneService, startTime: at(10) });
    expect(res.success).toBe(false);
    if (!res.success)
      expect(res.error).toBe(
        "Staff member not found, inactive, or doesn't take bookings"
      );
  });
});

describe("staff working hours", () => {
  // stf_1 works 9:00–12:00 every day at this branch
  const mornings = (): object[] => Array.from({ length: 7 }, (_, d) => ({ staffId: "stf_1", dayOfWeek: d, startTime: "09:00", endTime: "12:00", isAvailable: true }));

  it("refuses a time they aren't working, says their hours, and suggests their next working slot", async () => {
    mockScheduleFindMany.mockResolvedValue(mornings());
    const res = await validateCustomTime({ assignments: oneService, startTime: at(14) });
    if (!res.success) throw new Error(res.error);
    expect(res.data.ok).toBe(false);
    if (res.data.ok) return;
    expect(res.data.reason).toBe("staff-hours");
    expect(res.data.message).toMatch(/^Emma Wilson isn't working at that time \(Emma works 9:00 AM–12:00 PM on \w+days\)\.$/);
    expect(res.data.suggestionHHMM).toBe("09:00"); // the next morning
  });

  it("lets an edit keep the time a booking already has, outside their hours, as saving it does", async () => {
    mockScheduleFindMany.mockResolvedValue(mornings());
    vi.mocked(prisma.appointment.findFirst).mockResolvedValueOnce({ startTime: at(14), pastStaffIds: [], services: [{ staffId: "stf_1", duration: 30 }] } as never);
    const kept = await validateCustomTime({ assignments: oneService, startTime: at(14), excludeAppointmentId: "apt_self" });
    expect(kept.success && kept.data.ok).toBe(true);
    // Moved to another time outside their hours: checked again
    vi.mocked(prisma.appointment.findFirst).mockResolvedValueOnce({ startTime: at(14), pastStaffIds: [], services: [{ staffId: "stf_1", duration: 30 }] } as never);
    const moved = await validateCustomTime({ assignments: oneService, startTime: at(15), excludeAppointmentId: "apt_self" });
    expect(moved.success && moved.data.ok).toBe(false);
  });

  it("only offers slots inside their hours", async () => {
    mockScheduleFindMany.mockResolvedValue(mornings());
    const res = await getAvailableSlots({ assignments: oneService, date: at(10) });
    if (!res.success) throw new Error(res.error);
    const labels = res.data.map((s) => formatInTz(s.startTime, "HH:mm", TZ));
    expect(labels).toEqual(["09:00", "09:30", "10:00", "10:30", "11:00", "11:30"]);
  });
});

describe("getAppointmentsForCalendar", () => {
  it("gives each provider their time off in view (from any branch), for the lanes of people who no longer take bookings", async () => {
    mockAppointmentFindMany.mockResolvedValue([{ id: "a1", payments: [], services: [{ id: "as1", price: 10, duration: 30, staff: { id: "zoe", firstName: "Zoe", lastName: "Ng" } }] }]);
    mockTimeOffFindMany.mockResolvedValueOnce([{ staffId: "zoe", startDate: new Date("2026-12-15T00:00:00Z"), endDate: new Date("2026-12-16T00:00:00Z"), reason: "Holiday", createdBy: { firstName: "Sara", lastName: "Khan" } }]);
    mockCheckAuth.mockImplementation(async (perm: string) => (perm === "staff:view" ? null : { salonId: "salon_1", userId: "u1" })); // can't see staff's time off
    const res = await getAppointmentsForCalendar({ startDate: new Date("2026-12-14T00:00:00Z"), endDate: new Date("2026-12-21T00:00:00Z") });
    if (!res.success) throw new Error(res.error);
    expect(res.data[0].services[0].staff.daysOff).toEqual([{ from: "2026-12-15", to: "2026-12-16", reason: null, addedBy: "Sara Khan" }]); // the days, not why: they can't see staff's time off
    const where = (mockTimeOffFindMany.mock.calls[0][0] as { where: { staffId: unknown; salon: { OR: unknown[] } } }).where;
    expect(where.staffId).toEqual({ in: ["zoe"] });
    expect(where.salon.OR).toEqual(expect.arrayContaining([{ id: "salon_1" }]));
  });
});

describe("getLaneTimeOff", () => {
  it("gives everyone bookable here their time off on the days in view, past days included", async () => {
    mockTimeOffFindMany.mockResolvedValueOnce([{ staffId: "emma", startDate: new Date("2026-11-01T00:00:00Z"), endDate: new Date("2026-11-01T00:00:00Z"), reason: "Sick", createdBy: null }]);
    mockCheckAuth.mockImplementation(async (perm: string) => ({ userId: "u1", salonId: "salon_1", isSuperAdmin: false, perm })); // may see staff's time off too: told why
    const res = await getLaneTimeOff({ startDate: new Date("2026-11-01T00:00:00Z"), endDate: new Date("2026-11-07T23:59:59Z") });
    expect(res).toEqual({ success: true, data: { emma: [{ from: "2026-11-01", to: "2026-11-01", reason: "Sick", addedBy: null }] } });
    expect(mockCheckAuth).toHaveBeenLastCalledWith("staff:view"); // asked as the Time off list asks (the Staff module on too)
    const where = (mockTimeOffFindMany.mock.calls[0][0] as { where: { staff: object; salon: { OR: unknown[] } } }).where;
    expect(where.staff).toEqual({ userSalons: { some: expect.objectContaining({ salonId: "salon_1", isServiceProvider: true }) } }); // bookable here
    expect(where.salon.OR).toEqual(expect.arrayContaining([{ id: "salon_1" }])); // recorded at any branch
    // Overlapping the days in view, from two days earlier (a day off is stored as midnight UTC: this keeps it in every timezone)
    expect(where).toMatchObject({ startDate: { lte: new Date("2026-11-07T23:59:59Z") }, endDate: { gte: new Date("2026-10-30T00:00:00Z") } });
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";

// Every way a booking is saved holds its people's place at the branch until it's saved (holdStaffAtBranch), so
// someone removed from the branch meanwhile can't end up on it; the "no longer works here" refusal is said plainly.
const { db, mockHold, mockTimeOff } = vi.hoisted(() => ({
  db: {
    client: { findFirst: vi.fn(async () => ({ isActive: true })) },
    service: { findMany: vi.fn(async () => [{ id: "sv1", duration: 30, price: 20, isActive: true }]) },
    appointment: { findFirst: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    $queryRaw: vi.fn(async () => []),
    appointmentService: { updateMany: vi.fn(), update: vi.fn(), deleteMany: vi.fn(), createMany: vi.fn() },
  },
  mockHold: vi.fn(async () => undefined),
  mockTimeOff: vi.fn(async (): Promise<string | null> => null),
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/db-retry", () => ({ runSerializable: (fn: (tx: unknown) => Promise<unknown>) => fn(db) }));
vi.mock("@/lib/staff-providers", async (orig) => ({
  ...(await orig<typeof import("@/lib/staff-providers")>()),
  holdStaffAtBranch: (...a: unknown[]) => mockHold(...(a as [])),
  verifyStaffProviders: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/lib/appointment-segments", async (orig) => ({ ...(await orig<typeof import("@/lib/appointment-segments")>()), hasSegmentConflict: vi.fn(async () => false) }));
vi.mock("@/lib/staff-hours", async (orig) => ({
  ...(await orig<typeof import("@/lib/staff-hours")>()),
  staffHoursRefusal: vi.fn(async () => null),
  timeOffRefusal: (...a: unknown[]) => mockTimeOff(...(a as [])),
}));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: vi.fn(async () => ({ userId: "me", role: "OWNER", roleId: "r1", salonId: "main", isSuperAdmin: false })) }));
vi.mock("@/lib/permissions", () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock("./branch", () => ({ getOrganizationSalonIds: vi.fn(async () => ["main"]) }));
vi.mock("./audit", () => ({ logAudit: vi.fn() }));
vi.mock("./settings", () => ({ getSettings: vi.fn(async () => ({ success: true, data: { timezone: "UTC" } })) }));
vi.mock("@/lib/redis", () => ({ invalidateDashboardCache: vi.fn() }));
vi.mock("@/lib/payment-guards", () => ({ assertPaymentOwner: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("server-only", () => ({}));

import { StaffAway, StaffGone } from "@/lib/staff-providers";
import { createAppointment, rescheduleAppointment, updateAppointment, updateAppointmentStatus } from "./appointment";

const AT = new Date("2027-01-05T10:00:00Z");
const GONE = "Someone on this booking no longer works at this branch. Refresh the page and pick someone else.";
const booking = (status = "SCHEDULED"): object => ({ id: "a1", status, startTime: AT, endTime: new Date(AT.getTime() + 1_800_000), pastStaffIds: [], services: [{ id: "as1", staffId: "emma", duration: 30, order: 0, serviceId: "sv1", price: 20, active: true }] });

beforeEach((): void => {
  vi.clearAllMocks();
  mockHold.mockResolvedValue(undefined);
  mockTimeOff.mockResolvedValue(null);
});

describe("holding each person's place at the branch while a booking is saved", () => {
  it("a new booking holds its people, and says so plainly if one was removed meanwhile", async () => {
    mockHold.mockRejectedValueOnce(new StaffGone());
    const result = await createAppointment({ clientId: "c1", services: [{ serviceId: "sv1", staffId: "emma" }], startTime: AT });
    expect(result).toEqual({ success: false, error: GONE });
    expect(mockHold).toHaveBeenCalledWith(db, ["emma"], "main", [expect.objectContaining({ staffId: "emma", startMs: AT.getTime() })]); // her slice: checked again for time off
    expect(db.appointment.create).not.toHaveBeenCalled();
  });

  it("changing a booking does too", async () => {
    db.appointment.findFirst.mockResolvedValue(booking());
    mockHold.mockRejectedValueOnce(new StaffGone());
    const result = await updateAppointment("a1", { clientId: "c1", services: [{ serviceId: "sv1", staffId: "liam" }], startTime: AT });
    expect(result).toEqual({ success: false, error: GONE });
    expect(mockHold).toHaveBeenCalledWith(db, ["liam"], "main", [expect.objectContaining({ staffId: "liam" })]); // only the slice that changed
  });

  it("moving a booking does too", async () => {
    db.appointment.findFirst.mockResolvedValue(booking());
    mockHold.mockRejectedValueOnce(new StaffGone());
    const result = await rescheduleAppointment("a1", { startTime: new Date("2027-01-05T11:00:00Z"), staffId: "liam" });
    expect(result).toEqual({ success: false, error: GONE });
    expect(mockHold).toHaveBeenCalledWith(db, ["liam"], "main", [expect.objectContaining({ staffId: "liam" })]); // only the slice that changed
  });

  it("changing or moving a booking to someone else remembers who has had it, as it is in the save", async () => {
    db.appointment.findFirst.mockResolvedValue(booking()); // read as Emma's
    db.appointment.findUnique.mockResolvedValue({ startTime: AT, pastStaffIds: ["zoe"], services: [{ id: "as1", staffId: "emma", duration: 30 }] }); // still so in the save
    db.appointment.update.mockResolvedValue({ id: "a1", services: [], payments: [] });
    expect((await updateAppointment("a1", { clientId: "c1", services: [{ serviceId: "sv1", staffId: "nora" }], startTime: AT })).success).toBe(true);
    expect((await rescheduleAppointment("a1", { startTime: new Date("2027-01-05T11:00:00Z"), staffId: "nora" })).success).toBe(true);
    for (const [{ data }] of db.appointment.update.mock.calls as unknown as [{ data: { pastStaffIds?: string[] } }][]) expect(data.pastStaffIds).toEqual(["zoe", "emma"]);
    expect(db.appointment.update).toHaveBeenCalledTimes(2);
    const [sql, id] = db.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray, string];
    expect([sql.join("?"), id]).toEqual(["SELECT 1 FROM appointments WHERE id = ? FOR UPDATE", "a1"]); // held first
  });

  it("saves nothing over a booking someone else changed since it was read (e.g. gave it to Liam), so it isn't put back", async () => {
    db.appointment.findFirst.mockResolvedValue(booking()); // read as Emma's
    db.appointment.findUnique.mockResolvedValue({ startTime: AT, pastStaffIds: ["emma"], services: [{ staffId: "liam", duration: 30 }] }); // given to Liam meanwhile
    const changed = { success: false, error: "Someone else changed this appointment since you opened it, so nothing was saved. Refresh the page and try again." };
    expect(await updateAppointment("a1", { clientId: "c1", services: [{ serviceId: "sv1", staffId: "emma" }], startTime: AT, notes: "x" })).toEqual(changed);
    expect(await rescheduleAppointment("a1", { startTime: new Date("2027-01-05T11:00:00Z"), staffId: "emma" })).toEqual(changed);
    // Moved to another time meanwhile: the same
    db.appointment.findUnique.mockResolvedValue({ startTime: new Date("2027-01-05T15:00:00Z"), pastStaffIds: [], services: [{ staffId: "emma", duration: 30 }] });
    expect(await updateAppointment("a1", { clientId: "c1", services: [{ serviceId: "sv1", staffId: "emma" }], startTime: AT, notes: "x" })).toEqual(changed);
    // Its service lines replaced by another edit (same person and time): a move refuses too, as it updates the lines it read
    db.appointment.findUnique.mockResolvedValue({ startTime: AT, pastStaffIds: [], services: [{ id: "as2", staffId: "emma", duration: 30 }] });
    expect(await rescheduleAppointment("a1", { startTime: new Date("2027-01-05T11:00:00Z"), staffId: "emma" })).toEqual(changed);
    // Cancelled meanwhile (same lines, person and time): neither an edit nor a move goes ahead
    db.appointment.findUnique.mockResolvedValue({ startTime: AT, status: "CANCELLED", pastStaffIds: [], services: [{ id: "as1", staffId: "emma", duration: 30 }] });
    expect(await rescheduleAppointment("a1", { startTime: new Date("2027-01-05T11:00:00Z"), staffId: "emma" })).toEqual(changed);
    expect(await updateAppointment("a1", { clientId: "c1", services: [{ serviceId: "sv1", staffId: "emma" }], startTime: AT, notes: "x" })).toEqual(changed);
    expect(db.appointment.update).not.toHaveBeenCalled();
  });

  it("says who is off, and saves nothing, when time off was saved for them while the booking was being saved", async () => {
    mockHold.mockRejectedValueOnce(new StaffAway("Emma Wilson is off on Tue 5 Jan."));
    expect(await createAppointment({ clientId: "c1", services: [{ serviceId: "sv1", staffId: "emma" }], startTime: AT })).toEqual({ success: false, error: "Emma Wilson is off on Tue 5 Jan." });
    expect(db.appointment.create).not.toHaveBeenCalled();
  });

  it("reopening a cancelled booking does too, and says it can't be reopened when its person has left", async () => {
    db.appointment.findFirst.mockResolvedValue(booking("CANCELLED"));
    mockHold.mockRejectedValueOnce(new StaffGone());
    const result = await updateAppointmentStatus("a1", { status: "SCHEDULED" });
    expect(result).toEqual({ success: false, error: "Someone on this booking no longer works at this branch, so it can't be reopened. Book a new appointment with someone else instead." });
    expect(mockHold).toHaveBeenCalledWith(db, ["emma"], "main", [expect.objectContaining({ staffId: "emma" })], false); // time off only: its hours aren't checked again
  });

  it("won't reopen a booking on a day its person is now off", async () => {
    db.appointment.findFirst.mockResolvedValue(booking("NO_SHOW"));
    mockTimeOff.mockResolvedValueOnce("Emma Wilson is off on Tue 5 Jan (Holiday).");
    expect(await updateAppointmentStatus("a1", { status: "SCHEDULED" })).toEqual({ success: false, error: "Emma Wilson is off on Tue 5 Jan (Holiday)." });
    expect(mockTimeOff).toHaveBeenCalledWith("main", [{ staffId: "emma", startMs: AT.getTime(), endMs: AT.getTime() + 1_800_000 }]);
    expect(mockHold).not.toHaveBeenCalled();
  });

  it("only a status change that brings a booking back holds anyone", async () => {
    db.appointment.findFirst.mockResolvedValue(booking("SCHEDULED"));
    db.appointment.update.mockResolvedValue({ ...(booking("CONFIRMED") as object), client: {}, payments: [], services: [] });
    await updateAppointmentStatus("a1", { status: "CONFIRMED" });
    expect(mockHold).not.toHaveBeenCalled();
    expect(mockTimeOff).not.toHaveBeenCalled();
  });
});

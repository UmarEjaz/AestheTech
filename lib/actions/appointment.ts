"use server";

import { revalidatePath } from "next/cache";
import { TZDate } from "@date-fns/tz";
import { format } from "date-fns";
import { prisma } from "@/lib/prisma";
import { runSerializable } from "@/lib/db-retry";
import { assertPaymentOwner } from "@/lib/payment-guards";
import { primaryStaffId } from "@/lib/utils/appointment";
import { checkAuth } from "@/lib/auth-helpers";
import { hasPermission } from "@/lib/permissions";
import { formatCurrency } from "@/lib/utils/currency";
import {
  appointmentSchema,
  appointmentStatusSchema,
  rescheduleSchema,
  availableSlotsSchema,
  validateCustomTimeSchema,
  calendarQuerySchema,
  appointmentDepositSchema,
  AppointmentFormData,
  AppointmentStatusFormData,
  RescheduleFormData,
} from "@/lib/validations/appointment";
import { Prisma, AppointmentStatus, PaymentMethod } from "@prisma/client";
import { logAudit } from "./audit";
import { getSettings } from "./settings";
import { APPOINTMENT_NOT_FOUND, ActionResult, type DaysOff } from "@/lib/types";
import { invalidateDashboardCache } from "@/lib/redis";
import { getOrganizationSalonIds } from "./branch";
import { bookableStaffAt, familiarStaffIds } from "@/lib/bookable-staff";
import { bookingNow, holdStaffAtBranch, sameLines, sameSlices, StaffAway, StaffGone, verifyStaffProviders } from "@/lib/staff-providers";
import { busySegments, computeSegments, hasSegmentConflict, isOverlapConstraintError } from "@/lib/appointment-segments";
import { sameOrganizationAs } from "@/lib/org-scope";
import { changedSlices, loadStaffHours, offHoursRefusal, staffHoursRefusal, timeOffRefusal, worksDuring, type StaffHours } from "@/lib/staff-hours";

// Include relations for appointment list
const appointmentListInclude = Prisma.validator<Prisma.AppointmentInclude>()({
  client: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      phone: true,
      email: true,
      isWalkIn: true,
      // Loyalty comes WITH the appointment so checkout never has to look the client up in a
      // separate (capped) list — the appointment fetch is the authoritative source.
      loyaltyPoints: true,
    },
  },
  // All services (1..N), each with its own staff + price/duration snapshot. order 0 = primary
  // provider (the source of truth — there is no denormalized appointment.staff to keep in sync).
  services: {
    orderBy: { order: "asc" },
    select: {
      id: true,
      price: true,
      duration: true,
      service: { select: { id: true, name: true, points: true, category: { select: { id: true, name: true } } } },
      staff: { select: { id: true, firstName: true, lastName: true } },
    },
  },
  series: {
    select: {
      id: true,
      pattern: true,
      customWeeks: true,
      isActive: true,
    },
  },
  // Deposits/prepayments taken against this appointment (applied at checkout).
  payments: {
    select: { id: true, amount: true, method: true, paidAt: true },
    orderBy: { paidAt: "asc" },
  },
  // The sale this appointment was checked out into (null until checked out).
  sale: { select: { id: true } },
});

type RawAppointment = Prisma.AppointmentGetPayload<{
  include: typeof appointmentListInclude;
}>;

// Client components can't receive Prisma Decimal instances across the server→client boundary, so
// the money fields are exposed as plain numbers. `serializeAppointment` converts them before an
// appointment leaves any server action / page loader.
export type AppointmentListItem = Omit<RawAppointment, "services" | "payments"> & {
  // On the calendar, each provider also carries their time off, so a lane for someone who no longer takes bookings marks it too
  services: (Omit<RawAppointment["services"][number], "price" | "staff"> & { price: number; staff: RawAppointment["services"][number]["staff"] & { daysOff?: DaysOff[] } })[];
  payments: (Omit<RawAppointment["payments"][number], "amount"> & { amount: number })[];
};

function serializeAppointment(a: RawAppointment): AppointmentListItem {
  return {
    ...a,
    services: a.services.map((s) => ({ ...s, price: Number(s.price) })),
    payments: a.payments.map((p) => ({ ...p, amount: Number(p.amount) })),
  };
}

// Get appointments with filters
export async function getAppointments(params: {
  date?: Date;
  startDate?: Date;
  endDate?: Date;
  staffId?: string;
  clientId?: string;
  status?: AppointmentStatus;
  page?: number;
  limit?: number;
} = {}): Promise<ActionResult<{
  appointments: AppointmentListItem[];
  total: number;
  page: number;
  totalPages: number;
}>> {
  const authResult = await checkAuth("appointments:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const { date, startDate, endDate, staffId, clientId, status, page = 1, limit = 50 } = params;
  const safePage = Number.isInteger(page) && page > 0 ? page : 1;
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 50;
  const skip = (safePage - 1) * safeLimit;

  // Build date filter
  let dateFilter: Prisma.DateTimeFilter | undefined;

  if (date) {
    const dayStart = new Date(date);
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(date);
    dayEnd.setHours(23, 59, 59, 999);
    dateFilter = { gte: dayStart, lte: dayEnd };
  } else if (startDate || endDate) {
    dateFilter = {};
    if (startDate) dateFilter.gte = startDate;
    if (endDate) dateFilter.lte = endDate;
  }

  const where: Prisma.AppointmentWhereInput = {
    salonId: authResult.salonId,
    ...(dateFilter && { startTime: dateFilter }),
    // Filter by any appointment where this staff member performs a service (primary or secondary).
    ...(staffId && { services: { some: { staffId } } }),
    ...(clientId && { clientId }),
    ...(status && { status }),
  };

  try {
    const [appointments, total] = await Promise.all([
      prisma.appointment.findMany({
        where,
        include: appointmentListInclude,
        orderBy: { startTime: "asc" },
        skip,
        take: safeLimit,
      }),
      prisma.appointment.count({ where }),
    ]);

    return {
      success: true,
      data: {
        appointments: appointments.map(serializeAppointment),
        total,
        page: safePage,
        totalPages: Math.max(1, Math.ceil(total / safeLimit)),
      },
    };
  } catch (error) {
    console.error("Error fetching appointments:", error);
    return { success: false, error: "Failed to fetch appointments" };
  }
}

// Get single appointment
export async function getAppointment(id: string): Promise<ActionResult<AppointmentListItem>> {
  const authResult = await checkAuth("appointments:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    const appointment = await prisma.appointment.findFirst({
      where: { id, salonId: authResult.salonId },
      include: appointmentListInclude,
    });

    if (!appointment) {
      return { success: false, error: APPOINTMENT_NOT_FOUND };
    }

    return { success: true, data: serializeAppointment(appointment) };
  } catch (error) {
    console.error("Error fetching appointment:", error);
    return { success: false, error: "Failed to fetch appointment" };
  }
}

type ResolvedService = { id: string; duration: number; price: Prisma.Decimal; isActive: boolean };

// Validate all services on an appointment and compute the total duration.
// Returns a map (serviceId -> row) so callers can snapshot price/duration per line.
async function resolveServices(
  services: { serviceId: string; staffId: string }[],
  orgSalonIds: string[]
): Promise<
  | { ok: true; totalDuration: number; serviceMap: Map<string, ResolvedService> }
  | { ok: false; error: string }
> {
  const ids = services.map((s) => s.serviceId);
  const rows = await prisma.service.findMany({
    where: { id: { in: ids }, salonId: { in: orgSalonIds } },
    select: { id: true, duration: true, price: true, isActive: true },
  });
  const serviceMap = new Map<string, ResolvedService>(rows.map((s) => [s.id, s]));

  let totalDuration = 0;
  for (const s of services) {
    const row = serviceMap.get(s.serviceId);
    if (!row) return { ok: false, error: "A selected service was not found" };
    if (!row.isActive) return { ok: false, error: "A selected service is not available" };
    totalDuration += row.duration;
  }

  return { ok: true, totalDuration, serviceMap };
}

// Create appointment
export async function createAppointment(
  data: AppointmentFormData
): Promise<ActionResult<AppointmentListItem>> {
  const authResult = await checkAuth("appointments:create");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = appointmentSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { clientId, services, startTime, notes } = validationResult.data;
  // Primary provider = the first service's staff.
  const primaryStaff = services[0].staffId;

  try {
    // Get org salon IDs to validate cross-branch references within the organization
    const orgSalonIds = await getOrganizationSalonIds(authResult.salonId);

    // Resolve every service for duration/price and validity
    const serviceResolution = await resolveServices(services, orgSalonIds);
    if (!serviceResolution.ok) {
      return { success: false, error: serviceResolution.error };
    }
    const { totalDuration, serviceMap } = serviceResolution;

    // Calculate end time from the total duration across all services
    const endTime = new Date(startTime);
    endTime.setMinutes(endTime.getMinutes() + totalDuration);

    // Each provider must be free during the slice they actually work (per-service segments) —
    // so a multi-provider booking neither over-reserves nor lets a secondary provider double-book.
    const segments = computeSegments(
      startTime.getTime(),
      services.map((s) => ({ staffId: s.staffId, duration: serviceMap.get(s.serviceId)!.duration }))
    );
    const distinctStaffIds = Array.from(new Set(services.map((s) => s.staffId)));

    // Verify client exists and is active (org-scoped)
    const client = await prisma.client.findFirst({
      where: { id: clientId, salonId: { in: orgSalonIds } },
      select: { isActive: true },
    });

    if (!client || !client.isActive) {
      return { success: false, error: "Client not found or inactive" };
    }

    // Verify EVERY involved staff member is assigned to this branch, active, and a service
    // provider. Defense-in-depth — the dropdowns filter, but a scripted client could submit anything.
    const staffCheck = await verifyStaffProviders(distinctStaffIds, authResult.salonId);
    if (!staffCheck.ok) {
      return { success: false, error: staffCheck.error };
    }
    // Everyone must be working during their slice (their weekly hours here)
    const offHours = await staffHoursRefusal(authResult.salonId, segments);
    if (offHours) return { success: false, error: offHours };

    // Conflict check + write in ONE serializable transaction (with retry) so two concurrent
    // bookings can't both pass the check. The DB exclusion constraint is the final backstop; this
    // makes the friendly pre-check race-proof too.
    const outcome = await runSerializable(async (tx) => {
      await holdStaffAtBranch(tx, segments.map((g) => g.staffId), authResult.salonId, segments); // still there (and not off), and stays so until saved
      if (await hasSegmentConflict(tx, authResult.salonId, segments)) {
        return { ok: false as const };
      }
      const appt = await tx.appointment.create({
        data: {
          salonId: authResult.salonId,
          clientId,
          startTime,
          endTime,
          notes: notes || null,
          status: "SCHEDULED",
          services: {
            create: services.map((s, i) => {
              const row = serviceMap.get(s.serviceId)!;
              return {
                salonId: authResult.salonId,
                serviceId: s.serviceId,
                staffId: s.staffId,
                price: row.price,
                duration: row.duration,
                order: i,
                // Persist the busy window so the DB exclusion constraint can enforce no overlap.
                segmentStart: new Date(segments[i].startMs),
                segmentEnd: new Date(segments[i].endMs),
                active: true,
              };
            }),
          },
        },
        include: appointmentListInclude,
      });
      return { ok: true as const, appt };
    });
    if (!outcome.ok) {
      return { success: false, error: "This time slot conflicts with another appointment" };
    }
    const appointment = outcome.appt;

    await logAudit({
      action: "APPOINTMENT_CREATED",
      entityType: "Appointment",
      entityId: appointment.id,
      salonId: authResult.salonId,
      userId: authResult.userId,
      userRole: authResult.role,
      details: { clientId, staffId: primaryStaff, startTime: startTime.toISOString(), services: services.length },
    });

    revalidatePath("/dashboard/appointments");
    await invalidateDashboardCache(authResult.salonId);
    return { success: true, data: serializeAppointment(appointment) };
  } catch (error) {
    if (error instanceof StaffGone || error instanceof StaffAway) return { success: false, error: error.message }; // removed, or time off or hours saved meanwhile
    if (isOverlapConstraintError(error)) {
      return { success: false, error: "This time slot conflicts with another appointment" };
    }
    console.error("Error creating appointment:", error);
    return { success: false, error: "Failed to create appointment" };
  }
}

// Update appointment
export async function updateAppointment(
  id: string,
  data: AppointmentFormData
): Promise<ActionResult<AppointmentListItem>> {
  const authResult = await checkAuth("appointments:update");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = appointmentSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { clientId, services, startTime, notes } = validationResult.data;
  const primaryStaff = services[0].staffId;

  try {
    const existing = await prisma.appointment.findFirst({
      where: { id, salonId: authResult.salonId },
      select: { status: true, startTime: true, pastStaffIds: true, services: { orderBy: { order: "asc" }, select: { staffId: true, duration: true } } },
    });

    if (!existing) {
      return { success: false, error: "Appointment not found" };
    }

    if (existing.status === "COMPLETED" || existing.status === "CANCELLED") {
      return { success: false, error: "Cannot update completed or cancelled appointments" };
    }

    const orgSalonIds = await getOrganizationSalonIds(authResult.salonId);

    // Resolve every service for duration/price and validity
    const serviceResolution = await resolveServices(services, orgSalonIds);
    if (!serviceResolution.ok) {
      return { success: false, error: serviceResolution.error };
    }
    const { totalDuration, serviceMap } = serviceResolution;

    // Calculate end time from the total duration across all services
    const endTime = new Date(startTime);
    endTime.setMinutes(endTime.getMinutes() + totalDuration);

    // Verify client exists and is active (org-scoped)
    const client = await prisma.client.findFirst({
      where: { id: clientId, salonId: { in: orgSalonIds } },
      select: { isActive: true },
    });

    if (!client || !client.isActive) {
      return { success: false, error: "Client not found or inactive" };
    }

    // Each provider must be free during their own service slice (excluding this appointment).
    const segments = computeSegments(
      startTime.getTime(),
      services.map((s) => ({ staffId: s.staffId, duration: serviceMap.get(s.serviceId)!.duration }))
    );
    const distinctStaffIds = Array.from(new Set(services.map((s) => s.staffId)));
    const staffCheck = await verifyStaffProviders(distinctStaffIds, authResult.salonId, familiarStaffIds(existing));
    if (!staffCheck.ok) {
      return { success: false, error: staffCheck.error };
    }
    // Working hours: only for a person or time that changed (an untouched slice stays as it was)
    const offHours = await staffHoursRefusal(authResult.salonId, segments, computeSegments(existing.startTime.getTime(), existing.services));
    if (offHours) return { success: false, error: offHours };

    // Conflict check + write in one serializable transaction (with retry) + DB constraint backstop.
    const outcome = await runSerializable(async (tx) => {
      await holdStaffAtBranch(tx, segments.map((g) => g.staffId), authResult.salonId, changedSlices(segments, computeSegments(existing.startTime.getTime(), existing.services)));
      if (await hasSegmentConflict(tx, authResult.salonId, segments, id)) {
        return { ok: false as const };
      }
      // As it is now: changed by someone else since it was read (e.g. given to another person), nothing is saved over it
      const now = await bookingNow(tx, id, distinctStaffIds);
      if (!now || now.closed || !sameSlices(now.slices, computeSegments(existing.startTime.getTime(), existing.services))) return { ok: false as const, changed: true as const };
      const pastStaffIds = now.pastStaffIds; // who had it, with anyone this edit takes off it
      const appt = await tx.appointment.update({
        where: { id },
        data: {
          clientId,
          startTime,
          endTime,
          notes: notes || null,
          ...(pastStaffIds && { pastStaffIds }),
          // Replace the whole service set
          services: {
            deleteMany: {},
            create: services.map((s, i) => {
              const row = serviceMap.get(s.serviceId)!;
              return {
                salonId: authResult.salonId,
                serviceId: s.serviceId,
                staffId: s.staffId,
                price: row.price,
                duration: row.duration,
                order: i,
                // Refresh the busy window so the DB exclusion constraint stays accurate.
                segmentStart: new Date(segments[i].startMs),
                segmentEnd: new Date(segments[i].endMs),
                active: true,
              };
            }),
          },
        },
        include: appointmentListInclude,
      });
      return { ok: true as const, appt };
    });
    if (!outcome.ok) {
      return { success: false, error: "changed" in outcome ? BOOKING_CHANGED : "This time slot conflicts with another appointment" };
    }
    const appointment = outcome.appt;

    await logAudit({
      action: "APPOINTMENT_UPDATED",
      entityType: "Appointment",
      entityId: id,
      salonId: authResult.salonId,
      userId: authResult.userId,
      userRole: authResult.role,
      details: { clientId, staffId: primaryStaff, startTime: startTime.toISOString(), services: services.length },
    });

    revalidatePath("/dashboard/appointments");
    await invalidateDashboardCache(authResult.salonId);
    return { success: true, data: serializeAppointment(appointment) };
  } catch (error) {
    if (error instanceof StaffGone || error instanceof StaffAway) return { success: false, error: error.message }; // removed, or time off or hours saved meanwhile
    if (isOverlapConstraintError(error)) {
      return { success: false, error: "This time slot conflicts with another appointment" };
    }
    console.error("Error updating appointment:", error);
    return { success: false, error: "Failed to update appointment" };
  }
}

// Update appointment status
export async function updateAppointmentStatus(
  id: string,
  data: AppointmentStatusFormData
): Promise<ActionResult<AppointmentListItem>> {
  // Cancellation requires the dedicated cancel permission
  const requiredPermission = data.status === "CANCELLED" ? "appointments:cancel" : "appointments:update";
  const authResult = await checkAuth(requiredPermission);
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = appointmentStatusSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  try {
    const existing = await prisma.appointment.findFirst({
      where: { id, salonId: authResult.salonId },
      select: {
        status: true,
        startTime: true,
        endTime: true,
        services: { orderBy: { order: "asc" }, select: { staffId: true, duration: true } },
      },
    });

    if (!existing) {
      return { success: false, error: "Appointment not found" };
    }

    // Validate status transitions. NO_SHOW/CANCELLED can be reactivated back to
    // SCHEDULED ("undo no-show" / "reopen") so a late or returning client can still
    // be served and checked out.
    const validTransitions: Record<AppointmentStatus, AppointmentStatus[]> = {
      SCHEDULED: ["CONFIRMED", "IN_PROGRESS", "CANCELLED", "NO_SHOW"],
      CONFIRMED: ["IN_PROGRESS", "CANCELLED", "NO_SHOW"],
      IN_PROGRESS: ["COMPLETED", "CANCELLED"],
      COMPLETED: [],
      CANCELLED: ["SCHEDULED"],
      NO_SHOW: ["SCHEDULED"],
    };

    const allowedNextStatuses = validTransitions[existing.status];
    if (!allowedNextStatuses.includes(validationResult.data.status)) {
      return {
        success: false,
        error: `Cannot change status from ${existing.status} to ${validationResult.data.status}`,
      };
    }

    // Reactivating a NO_SHOW/CANCELLED appointment: make sure the slot is still free
    // (it may have been given to someone else in the meantime).
    const isReactivation =
      (existing.status === "NO_SHOW" || existing.status === "CANCELLED") &&
      validationResult.data.status === "SCHEDULED";
    const away = isReactivation ? await timeOffRefusal(authResult.salonId, computeSegments(existing.startTime.getTime(), existing.services)) : null;
    if (away) return { success: false, error: away };
    // Cancelled/no-show rows free the provider's slot (active=false); any other status keeps it
    // reserved.
    const rowsActive =
      validationResult.data.status !== "CANCELLED" && validationResult.data.status !== "NO_SHOW";

    // Reactivation must re-check availability; run that check + the status write in one serializable
    // transaction (with retry). Flipping rows back to active also hits the DB exclusion constraint
    // as the final backstop.
    const outcome = await runSerializable(async (tx) => {
      if (isReactivation) await holdStaffAtBranch(tx, existing.services.map((l) => l.staffId), authResult.salonId, computeSegments(existing.startTime.getTime(), existing.services), false); // time off only, as checked before
      if (
        isReactivation &&
        (await hasSegmentConflict(
          tx,
          authResult.salonId,
          computeSegments(existing.startTime.getTime(), existing.services),
          id
        ))
      ) {
        return { ok: false as const };
      }
      const appt = await tx.appointment.update({
        where: { id },
        data: {
          status: validationResult.data.status,
          services: { updateMany: { where: {}, data: { active: rowsActive } } },
        },
        include: appointmentListInclude,
      });
      return { ok: true as const, appt };
    });
    if (!outcome.ok) {
      return {
        success: false,
        error: "That time slot is no longer free — reschedule the appointment to reactivate it.",
      };
    }
    const appointment = outcome.appt;

    await logAudit({
      action: "APPOINTMENT_STATUS_CHANGED",
      entityType: "Appointment",
      entityId: id,
      salonId: authResult.salonId,
      userId: authResult.userId,
      userRole: authResult.role,
      details: { from: existing.status, to: validationResult.data.status },
    });

    revalidatePath("/dashboard/appointments");
    await invalidateDashboardCache(authResult.salonId);
    return { success: true, data: serializeAppointment(appointment) };
  } catch (error) {
    if (error instanceof StaffGone) return { success: false, error: "Someone on this booking no longer works at this branch, so it can't be reopened. Book a new appointment with someone else instead." };
    if (error instanceof StaffAway) return { success: false, error: error.message }; // time off or hours saved meanwhile
    if (isOverlapConstraintError(error)) {
      return {
        success: false,
        error: "That time slot is no longer free — reschedule the appointment to reactivate it.",
      };
    }
    console.error("Error updating appointment status:", error);
    return { success: false, error: "Failed to update appointment status" };
  }
}

// Reschedule appointment
export async function rescheduleAppointment(
  id: string,
  data: RescheduleFormData
): Promise<ActionResult<AppointmentListItem>> {
  const authResult = await checkAuth("appointments:update");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = rescheduleSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { startTime, staffId: newStaffId } = validationResult.data;

  try {
    const existing = await prisma.appointment.findFirst({
      where: { id, salonId: authResult.salonId },
      include: { services: { orderBy: { order: "asc" }, select: { id: true, duration: true, order: true, staffId: true } } },
    });

    if (!existing) {
      return { success: false, error: "Appointment not found" };
    }

    if (existing.status === "COMPLETED" || existing.status === "CANCELLED") {
      return { success: false, error: "Cannot reschedule completed or cancelled appointments" };
    }

    // Every appointment should have at least one service; guard defensively so deriving the
    // primary provider from services[0] can never throw (e.g. legacy rows from a schema change).
    if (existing.services.length === 0) {
      return { success: false, error: "This appointment has no services to reschedule." };
    }

    // The primary provider = the first service's staff. A crafted newStaffId could reassign the
    // appointment to an inactive, non-provider, or cross-branch user — verify before applying.
    const currentPrimary = primaryStaffId(existing.services);
    if (newStaffId && newStaffId !== currentPrimary) {
      const staffCheck = await verifyStaffProviders([newStaffId], authResult.salonId, familiarStaffIds(existing)); // same rule as editing: anyone on it or who had it may stay
      if (!staffCheck.ok) {
        return { success: false, error: staffCheck.error };
      }
    }

    const staffId = newStaffId || currentPrimary;

    // End time spans the total duration of all services
    const totalDuration = existing.services.reduce((sum, s) => sum + s.duration, 0);
    const endTime = new Date(startTime);
    endTime.setMinutes(endTime.getMinutes() + totalDuration);

    // Each provider must be free during their own service slice at the new time (this appointment
    // excluded). If the primary provider changed, its first service moves to the new staff.
    const rescheduleLines = existing.services.map((s, i) => ({
      staffId: i === 0 ? staffId : s.staffId,
      duration: s.duration,
    }));
    const rescheduleSegments = computeSegments(startTime.getTime(), rescheduleLines);
    const offHours = await staffHoursRefusal(authResult.salonId, rescheduleSegments, computeSegments(existing.startTime.getTime(), existing.services));
    if (offHours) return { success: false, error: offHours };

    // Conflict check + write in one serializable transaction (with retry) + DB constraint backstop.
    // The time changed, so refresh every service row's busy window (and move the primary line to the
    // new staff if it changed) to keep the constraint's data accurate.
    const outcome = await runSerializable(async (tx) => {
      await holdStaffAtBranch(tx, rescheduleSegments.map((g) => g.staffId), authResult.salonId, changedSlices(rescheduleSegments, computeSegments(existing.startTime.getTime(), existing.services)));
      if (await hasSegmentConflict(tx, authResult.salonId, rescheduleSegments, id)) {
        return { ok: false as const };
      }
      const now = await bookingNow(tx, id, rescheduleLines.map((l) => l.staffId)); // as it is now: changed since it was read (its lines too, which are updated by id), not moved
      if (!now || now.closed || !sameSlices(now.slices, computeSegments(existing.startTime.getTime(), existing.services)) || !sameLines(now.lineIds, existing.services)) return { ok: false as const, changed: true as const };
      const pastStaffIds = now.pastStaffIds;
      const appt = await tx.appointment.update({
        where: { id },
        data: {
          startTime,
          endTime,
          ...(pastStaffIds && { pastStaffIds }),
          services: {
            update: existing.services.map((s, i) => ({
              where: { id: s.id },
              data: {
                segmentStart: new Date(rescheduleSegments[i].startMs),
                segmentEnd: new Date(rescheduleSegments[i].endMs),
                ...(i === 0 && staffId !== currentPrimary ? { staffId } : {}),
              },
            })),
          },
        },
        include: appointmentListInclude,
      });
      return { ok: true as const, appt };
    });
    if (!outcome.ok) {
      return { success: false, error: "changed" in outcome ? BOOKING_CHANGED : "This time slot conflicts with another appointment" };
    }
    const appointment = outcome.appt;

    await logAudit({
      action: "APPOINTMENT_RESCHEDULED",
      entityType: "Appointment",
      entityId: id,
      salonId: authResult.salonId,
      userId: authResult.userId,
      userRole: authResult.role,
      details: { newStartTime: startTime.toISOString(), staffId },
    });

    revalidatePath("/dashboard/appointments");
    await invalidateDashboardCache(authResult.salonId);
    return { success: true, data: serializeAppointment(appointment) };
  } catch (error) {
    if (error instanceof StaffGone || error instanceof StaffAway) return { success: false, error: error.message }; // removed, or time off or hours saved meanwhile
    if (isOverlapConstraintError(error)) {
      return { success: false, error: "This time slot conflicts with another appointment" };
    }
    console.error("Error rescheduling appointment:", error);
    return { success: false, error: "Failed to reschedule appointment" };
  }
}

// Cancel appointment
export async function cancelAppointment(id: string): Promise<ActionResult<AppointmentListItem>> {
  const authResult = await checkAuth("appointments:cancel");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    const existing = await prisma.appointment.findFirst({
      where: { id, salonId: authResult.salonId },
      select: { status: true },
    });

    if (!existing) {
      return { success: false, error: "Appointment not found" };
    }

    if (existing.status === "COMPLETED") {
      return { success: false, error: "Cannot cancel completed appointments" };
    }

    if (existing.status === "CANCELLED") {
      return { success: false, error: "Appointment is already cancelled" };
    }

    const appointment = await prisma.appointment.update({
      where: { id },
      // Free the provider's slot: cancelled service rows drop out of the overlap constraint.
      data: { status: "CANCELLED", services: { updateMany: { where: {}, data: { active: false } } } },
      include: appointmentListInclude,
    });

    await logAudit({
      action: "APPOINTMENT_CANCELLED",
      entityType: "Appointment",
      entityId: id,
      salonId: authResult.salonId,
      userId: authResult.userId,
      userRole: authResult.role,
    });

    revalidatePath("/dashboard/appointments");
    await invalidateDashboardCache(authResult.salonId);
    return { success: true, data: serializeAppointment(appointment) };
  } catch (error) {
    console.error("Error cancelling appointment:", error);
    return { success: false, error: "Failed to cancel appointment" };
  }
}

// Delete appointment (permanent - admin only)
export async function deleteAppointment(id: string): Promise<ActionResult<void>> {
  const authResult = await checkAuth("appointments:delete");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    // Verify appointment belongs to this salon before deleting
    const existing = await prisma.appointment.findFirst({
      where: { id, salonId: authResult.salonId },
      select: {
        id: true,
        clientId: true,
        startTime: true,
        services: { orderBy: { order: "asc" }, select: { staffId: true } },
      },
    });

    if (!existing) {
      return { success: false, error: "Appointment not found" };
    }

    // Real money may be held against this appointment as an un-applied deposit. Permanently
    // deleting would erase that record with no refund or trace, so refuse — the owner must
    // Cancel the appointment instead (which keeps the record and prompts a refund). Deposits
    // already applied to an invoice are safe: they stay owned by the invoice (appointmentId
    // is cleared to null on delete), never orphaned.
    // Check the held-deposit guard and delete in one serializable transaction, so a deposit taken
    // in the gap between them can't slip past the guard and be orphaned by the delete.
    const deleteOutcome = await runSerializable(async (tx) => {
      const heldDeposit = await tx.payment.aggregate({
        where: { appointmentId: id, invoiceId: null },
        _sum: { amount: true },
      });
      if (Number(heldDeposit._sum.amount ?? 0) > 0) {
        return { ok: false as const };
      }
      await tx.appointment.delete({ where: { id } });
      return { ok: true as const };
    });
    if (!deleteOutcome.ok) {
      return {
        success: false,
        error: "This appointment has a held deposit. Cancel it and refund the deposit before deleting.",
      };
    }

    await logAudit({
      action: "APPOINTMENT_DELETED",
      entityType: "Appointment",
      entityId: id,
      salonId: authResult.salonId,
      userId: authResult.userId,
      userRole: authResult.role,
      details: { clientId: existing.clientId, staffId: existing.services[0]?.staffId ?? null, startTime: existing.startTime },
    });

    revalidatePath("/dashboard/appointments");
    await invalidateDashboardCache(authResult.salonId);
    return { success: true, data: undefined };
  } catch (error) {
    console.error("Error deleting appointment:", error);
    return { success: false, error: "Failed to delete appointment" };
  }
}

// Get available time slots for an appointment on a given date. Takes the ordered service→staff
// assignments so slots are validated per-provider-per-segment (a slot is offered only when every
// provider is free during the exact slice they'd work), matching createAppointment.
// Shared booking setup for getAvailableSlots + validateCustomTime, so both use identical rules
// (durations, salon-tz business-hours window, booking interval, and existing bookings as segments).
// `anchor` is any instant whose salon-tz calendar day defines the window.
async function buildBookingContext(
  salonId: string,
  assignments: { serviceId: string; staffId: string }[],
  anchor: Date,
  excludeAppointmentId?: string
): Promise<
  | {
      ok: true;
      lines: { staffId: string; duration: number }[];
      totalDuration: number;
      tz: string;
      slotInterval: number;
      dayStart: TZDate;
      dayEnd: TZDate;
      existingSegments: ReturnType<typeof computeSegments>;
      hours: StaffHours;
      /** May this slice go ahead as far as working hours go? Yes when they work then, or it's one the booking already has. */
      works: (seg: ReturnType<typeof computeSegments>[number]) => boolean;
    }
  | { ok: false; error: string }
> {
  const allStaffIds = Array.from(new Set(assignments.map((a) => a.staffId)));

  // Reject an invalid staff id (another branch, inactive, or not a provider) BEFORE the availability
  // lookups — otherwise it matches no existing segment and every slot looks free. Owning this here
  // (rather than in each caller) keeps getAvailableSlots/validateCustomTime in parity automatically.
  // When changing a booking, whoever is on it or had it may stay or go back (see verifyStaffProviders)
  const editing = excludeAppointmentId
    ? await prisma.appointment.findFirst({ where: { id: excludeAppointmentId, salonId }, select: { startTime: true, pastStaffIds: true, services: { orderBy: { order: "asc" }, select: { staffId: true, duration: true } } } })
    : null;
  // The booking's slices as they are now: kept unchanged, they aren't held to working hours again (as when it's saved)
  const unchanged = editing ? computeSegments(editing.startTime.getTime(), editing.services) : [];
  const staffCheck = await verifyStaffProviders(allStaffIds, salonId, editing ? familiarStaffIds(editing) : []);
  if (!staffCheck.ok) {
    return { ok: false, error: staffCheck.error };
  }

  // Resolve durations (org-scoped) and read settings CONCURRENTLY — settings don't depend on the
  // org/service lookup, and this runs on every debounced keystroke, so avoid serial round trips.
  // resolveServices owns the "found + active" rule (used by createAppointment too), so availability
  // and booking stay in lockstep — no second copy of the rule to drift. Settings don't depend on it,
  // so both run concurrently (this runs on every debounced keystroke — avoid serial round trips).
  const [serviceResolution, settingsResult, hours] = await Promise.all([
    getOrganizationSalonIds(salonId).then((orgSalonIds) => resolveServices(assignments, orgSalonIds)),
    getSettings(),
    loadStaffHours(salonId, allStaffIds, anchor.getTime()),
  ]);
  if (!serviceResolution.ok) {
    return { ok: false, error: serviceResolution.error };
  }
  const { totalDuration, serviceMap } = serviceResolution;
  const lines = assignments.map((a) => ({
    staffId: a.staffId,
    duration: serviceMap.get(a.serviceId)!.duration,
  }));

  // Business hours + booking interval from settings. A failed read must NOT silently fall back to
  // UTC/09:00–19:00 — that would report times outside the salon's real hours as bookable.
  if (!settingsResult.success) {
    return { ok: false, error: "Couldn't load salon settings" };
  }
  const settings = settingsResult.data;
  const tz = settings.timezone || "UTC";
  // Honor the salon's configured booking interval (default 30 min). Round to whole minutes and
  // clamp to the allowed 15–120 range so a bad stored value can't break the slot list.
  const slotInterval = Math.min(120, Math.max(15, Math.round(settings.appointmentInterval) || 30));

  const parseTime = (timeStr: string): [number, number] | null => {
    const parts = timeStr?.split(":");
    if (!parts || parts.length !== 2) return null;
    const hour = parseInt(parts[0], 10);
    const min = parseInt(parts[1], 10);
    if (isNaN(hour) || isNaN(min) || hour < 0 || hour > 23 || min < 0 || min > 59) {
      return null;
    }
    return [hour, min];
  };
  // A malformed stored value must NOT silently default to 09:00–19:00 — that would compute
  // availability against the wrong window and report out-of-hours times as bookable.
  const open = parseTime(settings.businessHoursStart);
  const close = parseTime(settings.businessHoursEnd);
  if (!open || !close) {
    return { ok: false, error: "Salon business hours are not configured correctly" };
  }
  const [startHour, startMin] = open;
  const [endHour, endMin] = close;

  // Build the day's business-hours window in the SALON timezone from the anchor's calendar day.
  const dayInTz = new TZDate(anchor, tz);
  const y = dayInTz.getFullYear();
  const mo = dayInTz.getMonth();
  const dd = dayInTz.getDate();
  const dayStart = new TZDate(y, mo, dd, startHour, startMin, 0, 0, tz);
  const dayEnd = new TZDate(y, mo, dd, endHour, endMin, 0, 0, tz);

  // Existing appointments that day involving any of our providers, precomputed as provider segments.
  const existingAppointments = await prisma.appointment.findMany({
    where: {
      salon: sameOrganizationAs(salonId), // busy at any branch is busy
      services: { some: { staffId: { in: allStaffIds } } },
      startTime: { lt: new Date(dayEnd.getTime()) },
      endTime: { gt: new Date(dayStart.getTime()) },
      status: { notIn: ["CANCELLED", "NO_SHOW"] },
      ...(excludeAppointmentId && { id: { not: excludeAppointmentId } }),
    },
    select: {
      startTime: true,
      services: { orderBy: { order: "asc" }, select: { staffId: true, duration: true, segmentEnd: true } },
    },
  });
  // Their busy time, a repeat booking's buffer included
  const existingSegments = existingAppointments.flatMap((apt) => busySegments(apt.startTime.getTime(), apt.services));

  const works = (seg: ReturnType<typeof computeSegments>[number]): boolean =>
    unchanged.some((u) => u.staffId === seg.staffId && u.startMs === seg.startMs && u.endMs === seg.endMs) || worksDuring(hours, seg, tz);
  return { ok: true, lines, totalDuration, tz, slotInterval, dayStart, dayEnd, existingSegments, hours, works };
}

export async function getAvailableSlots(params: {
  assignments: { serviceId: string; staffId: string }[];
  date: Date;
  excludeAppointmentId?: string; // Exclude this appointment from conflict check (for edit mode)
}): Promise<ActionResult<{ startTime: Date; endTime: Date }[]>> {
  const authResult = await checkAuth("appointments:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validated = availableSlotsSchema.safeParse(params);
  if (!validated.success) {
    return { success: false, error: validated.error.issues[0].message };
  }
  const { assignments, date, excludeAppointmentId } = validated.data;

  try {
    // buildBookingContext validates the staff providers before computing availability.
    const ctx = await buildBookingContext(authResult.salonId, assignments, date, excludeAppointmentId);
    if (!ctx.ok) {
      return { success: false, error: ctx.error };
    }
    const { lines, totalDuration, tz, slotInterval, dayStart, dayEnd, existingSegments, works } = ctx;
    const dayEndMs = dayEnd.getTime();

    // Calculate available slots
    const slots: { startTime: Date; endTime: Date }[] = [];
    const currentTime = new TZDate(dayStart.getTime(), tz);

    // Generate slots at the configured interval
    while (currentTime.getTime() < dayEndMs) {
      const slotStartMs = currentTime.getTime();
      const slotEndMs = slotStartMs + totalDuration * 60_000;

      // Check if slot fits within business hours
      if (slotEndMs <= dayEndMs) {
        // A slot is free only if EVERY provider is free during the exact slice they'd work.
        const slotSegs = computeSegments(slotStartMs, lines);
        const conflict = slotSegs.some((a) =>
          existingSegments.some(
            (b) => a.staffId === b.staffId && a.startMs < b.endMs && a.endMs > b.startMs
          )
        );
        // ...and working then (their weekly hours here)
        if (!conflict && slotSegs.every(works)) {
          slots.push({ startTime: new Date(slotStartMs), endTime: new Date(slotEndMs) });
        }
      }

      // Move to the next slot boundary (configured interval)
      currentTime.setMinutes(currentTime.getMinutes() + slotInterval);
    }

    return { success: true, data: slots };
  } catch (error) {
    console.error("Error getting available slots:", error);
    return { success: false, error: "Failed to get available slots" };
  }
}

// Validate a single typed custom start time using the SAME business-hours + conflict logic as
// getAvailableSlots. Returns a friendly reason so the booking form can warn inline instead of
// letting an invalid time reach the server and fail on submit.
export async function validateCustomTime(params: {
  assignments: { serviceId: string; staffId: string }[];
  startTime: Date;
  excludeAppointmentId?: string;
}): Promise<
  ActionResult<{
    ok: boolean;
    reason?: "past" | "outside-hours" | "staff-hours" | "conflict";
    /** For "staff-hours": who isn't working then, and their hours that day. */
    message?: string;
    openLabel?: string;
    closeLabel?: string;
    // Next bookable slot at/after the requested time (so the form can offer a one-tap fix). The
    // search rolls forward to later days when the requested day has no free slot left, so the
    // suggestion may fall on a different calendar day — suggestionDateISO carries that day (salon-tz
    // "yyyy-MM-dd") so the form can move to it, and suggestionLabel names the day when it differs.
    suggestionLabel?: string;
    suggestionHHMM?: string;
    suggestionDateISO?: string;
  }>
> {
  const authResult = await checkAuth("appointments:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validated = validateCustomTimeSchema.safeParse(params);
  if (!validated.success) {
    return { success: false, error: validated.error.issues[0].message };
  }
  const { assignments, startTime, excludeAppointmentId } = validated.data;

  try {
    // buildBookingContext validates the staff providers before computing availability.
    const ctx = await buildBookingContext(authResult.salonId, assignments, startTime, excludeAppointmentId);
    if (!ctx.ok) {
      return { success: false, error: ctx.error };
    }
    const { lines, totalDuration, tz, slotInterval, dayStart, dayEnd, existingSegments, hours, works } = ctx;
    const startMs = startTime.getTime();
    const totalMs = totalDuration * 60_000;
    const endMs = startMs + totalMs;
    const now = Date.now();
    const dayStartMs = dayStart.getTime();
    const dayEndMs = dayEnd.getTime();
    // How far ahead the "next free slot" search will roll when the requested day is full/closed.
    const SUGGESTION_HORIZON_DAYS = 14;
    const allStaffIds = Array.from(new Set(lines.map((l) => l.staffId)));
    // The salon-local open/close wall-clock, reused to rebuild the window on later days.
    const openHour = dayStart.getHours();
    const openMin = dayStart.getMinutes();
    const closeHour = dayEnd.getHours();
    const closeMin = dayEnd.getMinutes();

    const clashesWith = (atMs: number, segs: typeof existingSegments): boolean => {
      const cand = computeSegments(atMs, lines);
      // Someone not working then counts as unavailable too, so suggestions only offer workable times
      return cand.some((a) =>
        !works(a) || segs.some((b) => a.staffId === b.staffId && a.startMs < b.endMs && a.endMs > b.startMs)
      );
    };
    const hasClash = (atMs: number): boolean => clashesWith(atMs, existingSegments);

    // Scan ONE day's [open, close) window for the first non-past, conflict-free slot. Step a TZDate
    // from the day's open by the booking interval (like getAvailableSlots) so slots stay grid-aligned
    // and a DST day keeps wall-clock alignment. `floorMs` skips slots before the requested time.
    const scanDay = (
      openMs: number,
      closeMs: number,
      floorMs: number,
      segs: typeof existingSegments
    ): number | null => {
      const floor = Math.max(floorMs, now);
      const cursor = new TZDate(openMs, tz);
      while (cursor.getTime() < closeMs) {
        const t = cursor.getTime();
        cursor.setMinutes(cursor.getMinutes() + slotInterval);
        if (t < floor) continue;
        if (t + totalMs > closeMs) break;
        if (!clashesWith(t, segs)) return t;
      }
      return null;
    };

    // Existing bookings for the days AFTER the requested one, fetched once and only if needed.
    let futureSegments: typeof existingSegments | null = null;
    const dayWindow = (offset: number): { openMs: number; closeMs: number } => {
      const d = new TZDate(dayStartMs, tz);
      d.setDate(d.getDate() + offset);
      const y = d.getFullYear();
      const mo = d.getMonth();
      const dd = d.getDate();
      return {
        openMs: new TZDate(y, mo, dd, openHour, openMin, 0, 0, tz).getTime(),
        closeMs: new TZDate(y, mo, dd, closeHour, closeMin, 0, 0, tz).getTime(),
      };
    };
    const loadFutureSegments = async (): Promise<typeof existingSegments> => {
      if (futureSegments) return futureSegments;
      const rangeStart = dayWindow(1).openMs;
      const rangeEnd = dayWindow(SUGGESTION_HORIZON_DAYS).closeMs;
      const appts = await prisma.appointment.findMany({
        where: {
          salon: sameOrganizationAs(authResult.salonId),
          services: { some: { staffId: { in: allStaffIds } } },
          startTime: { lt: new Date(rangeEnd) },
          endTime: { gt: new Date(rangeStart) },
          status: { notIn: ["CANCELLED", "NO_SHOW"] },
          ...(excludeAppointmentId && { id: { not: excludeAppointmentId } }),
        },
        select: {
          startTime: true,
          services: { orderBy: { order: "asc" }, select: { staffId: true, duration: true, segmentEnd: true } },
        },
      });
      futureSegments = appts.flatMap((apt) => busySegments(apt.startTime.getTime(), apt.services));
      return futureSegments;
    };

    // First bookable slot at/after `fromMs` on the requested day, else rolling forward to later days.
    const findNextFree = async (fromMs: number): Promise<number | null> => {
      const sameDay = scanDay(dayStartMs, dayEndMs, fromMs, existingSegments);
      if (sameDay !== null) return sameDay;
      const future = await loadFutureSegments();
      for (let offset = 1; offset <= SUGGESTION_HORIZON_DAYS; offset++) {
        const { openMs, closeMs } = dayWindow(offset);
        const hit = scanDay(openMs, closeMs, openMs, future);
        if (hit !== null) return hit;
      }
      return null;
    };

    const requestedDayISO = format(dayStart, "yyyy-MM-dd");
    const suggest = (ms: number | null): { suggestionHHMM?: string; suggestionLabel?: string; suggestionDateISO?: string } => {
      if (ms === null) return {};
      const d = new TZDate(ms, tz);
      const mm = String(d.getMinutes()).padStart(2, "0");
      const iso = format(d, "yyyy-MM-dd");
      const timeLabel = format(d, mm === "00" ? "h a" : "h:mm a");
      return {
        suggestionHHMM: `${String(d.getHours()).padStart(2, "0")}:${mm}`,
        // Name the day only when the suggestion isn't on the requested day (avoids a misleading
        // bare "Use 9 AM" that would otherwise apply to the wrong date).
        suggestionLabel: iso === requestedDayISO ? timeLabel : `${format(d, "EEE MMM d")}, ${timeLabel}`,
        suggestionDateISO: iso,
      };
    };

    // 1) Past times can't be booked (only possible for today).
    if (startMs < now) {
      return { success: true, data: { ok: false, reason: "past", ...suggest(await findNextFree(now)) } };
    }

    // 2) Must sit fully inside the salon's business hours for that day.
    if (startMs < dayStartMs || endMs > dayEndMs) {
      return {
        success: true,
        data: {
          ok: false,
          reason: "outside-hours",
          openLabel: format(dayStart, "h:mm a"),
          closeLabel: format(dayEnd, "h:mm a"),
          ...suggest(await findNextFree(dayStartMs)),
        },
      };
    }

    // 3) Everyone must be working during their slice (weekly hours here).
    const offHours = await offHoursRefusal(hours, computeSegments(startMs, lines).filter((seg) => !works(seg)), tz);
    if (offHours) {
      return { success: true, data: { ok: false, reason: "staff-hours", message: offHours, ...suggest(await findNextFree(startMs)) } };
    }

    // 4) No provider may already be booked during the slice they'd work.
    if (hasClash(startMs)) {
      return { success: true, data: { ok: false, reason: "conflict", ...suggest(await findNextFree(startMs)) } };
    }

    return { success: true, data: { ok: true } };
  } catch (error) {
    console.error("Error validating custom time:", error);
    return { success: false, error: "Failed to validate time" };
  }
}

// Get staff members who can perform appointments
export async function getStaffForAppointments(): Promise<ActionResult<{
  id: string;
  firstName: string;
  lastName: string;
  daysOff: DaysOff[]; // their recent and coming time off in this organization, so the calendar can mark those days
}[]>> {
  const authResult = await checkAuth("appointments:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    // Resolve staff via branch membership (UserSalon). User.salonId is volatile (it's the
    // user's last-used branch) so it can't be used to determine who works at this branch.
    // Restricts to service providers — function is "for appointments" so non-providers
    // should never be returned.
    const orgIds = await getOrganizationSalonIds(authResult.salonId);
    const staffRows = await prisma.userSalon.findMany({
      where: bookableStaffAt(authResult.salonId),
      select: {
        user: { select: { id: true, firstName: true, lastName: true, timeOff: { where: { salonId: { in: orgIds }, endDate: { gte: new Date(Date.now() - 2 * 86_400_000) } }, select: { startDate: true, endDate: true, reason: true, createdBy: { select: { firstName: true, lastName: true } } } } } },
      },
      distinct: ["userId"],
      orderBy: { user: { firstName: "asc" } },
    });
    const why = toDaysOff(staffRows.some((r) => r.user.timeOff.length > 0) && (await seesWhyOff())), staff = staffRows.map(({ user: { timeOff, ...u } }) => ({ ...u, daysOff: timeOff.map(why) }));

    return { success: true, data: staff };
  } catch (error) {
    console.error("Error fetching staff:", error);
    return { success: false, error: "Failed to fetch staff" };
  }
}

const BOOKING_CHANGED = "Someone else changed this appointment since you opened it, so nothing was saved. Refresh the page and try again.";
type TimeOffRow = { startDate: Date; endDate: Date; reason: string | null; createdBy: { firstName: string; lastName: string } | null };
// `why`: the reason only for those who may see someone's time off (Staff view); everyone else sees just the days
const toDaysOff = (why: boolean) => (t: TimeOffRow): DaysOff => ({ from: t.startDate.toISOString().slice(0, 10), to: t.endDate.toISOString().slice(0, 10), reason: why ? t.reason : null, addedBy: t.createdBy && `${t.createdBy.firstName} ${t.createdBy.lastName}` });
const seesWhyOff = async (): Promise<boolean> => (await checkAuth("staff:view")) !== null; // as the Time off list itself (Staff module on)

// Get appointments for calendar view (optimized for date range)
export async function getAppointmentsForCalendar(params: {
  startDate: Date;
  endDate: Date;
  staffId?: string;
  staffIds?: string[];
}): Promise<ActionResult<AppointmentListItem[]>> {
  const authResult = await checkAuth("appointments:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validated = calendarQuerySchema.safeParse(params);
  if (!validated.success) {
    return { success: false, error: validated.error.issues[0].message };
  }
  const { startDate, endDate, staffId, staffIds } = validated.data;
  // Accept a single id (legacy) or a list; empty/omitted list means "all staff".
  const ids = staffIds && staffIds.length > 0 ? staffIds : staffId ? [staffId] : [];

  try {
    const appointments = await prisma.appointment.findMany({
      where: {
        salonId: authResult.salonId,
        startTime: { gte: startDate, lte: endDate },
        // Any appointment where one of these staff performs a service (primary or secondary).
        ...(ids.length > 0 && { services: { some: { staffId: { in: ids } } } }),
      },
      include: appointmentListInclude,
      orderBy: { startTime: "asc" },
    });

    // Everyone's time off in this range (recorded at any branch), for the lanes of people not in the bookable list
    const providerIds = [...new Set(appointments.flatMap((a) => a.services.map((sv) => sv.staff.id)))];
    const offRows = providerIds.length === 0 ? [] : await prisma.timeOff.findMany({
      where: { staffId: { in: providerIds }, salon: sameOrganizationAs(authResult.salonId), startDate: { lte: endDate }, endDate: { gte: new Date(startDate.getTime() - 2 * 86_400_000) } },
      select: { staffId: true, startDate: true, endDate: true, reason: true, createdBy: { select: { firstName: true, lastName: true } } },
    });
    const offBy = new Map<string, DaysOff[]>(); // grouped once, not re-filtered for every service
    const why = toDaysOff(offRows.length > 0 && (await seesWhyOff()));
    for (const t of offRows) offBy.set(t.staffId, [...(offBy.get(t.staffId) ?? []), why(t)]);
    const daysOffOf = (id: string): DaysOff[] => offBy.get(id) ?? [];
    const data = appointments.map(serializeAppointment).map((a) => ({ ...a, services: a.services.map((sv) => ({ ...sv, staff: { ...sv.staff, daysOff: daysOffOf(sv.staff.id) } })) }));
    return { success: true, data };
  } catch (error) {
    console.error("Error fetching appointments for calendar:", error);
    return { success: false, error: "Failed to fetch appointments" };
  }
}

/**
 * The time off, in the calendar's dates, of everyone who can be booked at this branch (recorded at any branch), so
 * their lanes show "Off" on any day viewed, past days included (the staff list carries only what's coming up).
 */
export async function getLaneTimeOff(params: { startDate: Date; endDate: Date }): Promise<ActionResult<Record<string, DaysOff[]>>> {
  const authResult = await checkAuth("appointments:view");
  if (!authResult) return { success: false, error: "You don't have permission to do this." };
  const validated = calendarQuerySchema.safeParse(params);
  if (!validated.success) return { success: false, error: validated.error.issues[0].message };
  const { startDate, endDate } = validated.data;
  try {
    const rows = await prisma.timeOff.findMany({
      where: { staff: { userSalons: { some: bookableStaffAt(authResult.salonId) } }, salon: sameOrganizationAs(authResult.salonId), startDate: { lte: endDate }, endDate: { gte: new Date(startDate.getTime() - 2 * 86_400_000) } },
      select: { staffId: true, startDate: true, endDate: true, reason: true, createdBy: { select: { firstName: true, lastName: true } } },
    });
    const byStaff: Record<string, DaysOff[]> = {};
    const why = toDaysOff(rows.length > 0 && (await seesWhyOff()));
    for (const t of rows) (byStaff[t.staffId] ??= []).push(why(t));
    return { success: true, data: byStaff };
  } catch (error) {
    console.error("Error fetching time off for the calendar:", error);
    return { success: false, error: "Failed to fetch time off" };
  }
}

// ============================================
// RECURRING APPOINTMENT SERIES
// ============================================
// NOTE: Recurring series functionality has been moved to lib/actions/recurring-series.ts
// Import directly from that file for:
// - createRecurringSeries, getRecurringSeries, getRecurringSeriesById
// - updateRecurringSeries, updateSeriesAppointments, cancelRecurringSeries
// - pauseSeries, resumeSeries, extendSeries, cloneSeries
// - addExceptionDate, removeExceptionDate, getExceptionDates
// - detachOccurrence, cancelFromDate, getAlternativeSlots
// - getPatternLabel, RecurringSeriesListItem (type)

// ============================================
// APPOINTMENT DEPOSITS / PREPAYMENTS
// ============================================

/**
 * Records a deposit/prepayment against an appointment (before checkout). Stored as
 * a Payment with appointmentId set and invoiceId null — a held prepayment that is
 * applied to the invoice when the appointment is later checked out.
 */
export async function addAppointmentDeposit(
  appointmentId: string,
  data: { amount: number; method: PaymentMethod }
): Promise<ActionResult<{ id: string; depositPaid: number }>> {
  const authResult = await checkAuth("appointments:update");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }
  // Recording a deposit creates a Payment (real money), so also require a financial permission —
  // editing appointments alone shouldn't grant the ability to take payments.
  if (
    !(await hasPermission(
      authResult.roleId,
      "sales:create",
      authResult.isSuperAdmin,
      authResult.salonId,
      authResult.userId
    ))
  ) {
    return { success: false, error: "You don't have permission to take payments." };
  }

  const parsed = appointmentDepositSchema.safeParse(data);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }
  const amount = Math.round(parsed.data.amount * 100) / 100;
  const method = parsed.data.method;
  // For a currency-formatted balance-due message if the deposit exceeds the outstanding amount.
  const currencyCode =
    (await prisma.settings.findUnique({ where: { salonId: authResult.salonId }, select: { currencyCode: true } }))
      ?.currencyCode ?? "USD";

  try {
    // Re-read state, bound the deposit to the outstanding balance, and insert atomically so a
    // concurrent checkout/deposit can't push the appointment past its total. Serializable +
    // retry closes the write-skew window where two deposits both read the same balance.
    const outcome = await runSerializable(async (tx) => {
      const appointment = await tx.appointment.findFirst({
        where: { id: appointmentId, salonId: authResult.salonId },
        select: {
          id: true,
          status: true,
          sale: { select: { id: true } },
          services: { select: { price: true } },
          payments: { select: { amount: true } },
        },
      });
      if (!appointment) {
        return { ok: false as const, error: "Appointment not found" };
      }
      if (appointment.sale) {
        return { ok: false as const, error: "This appointment has already been checked out." };
      }
      if (appointment.status === "CANCELLED" || appointment.status === "NO_SHOW") {
        return { ok: false as const, error: "Can't take a deposit on a cancelled or no-show appointment." };
      }

      const serviceTotal = appointment.services.reduce((sum, s) => sum + Number(s.price), 0);
      const alreadyPaid = appointment.payments.reduce((sum, p) => sum + Number(p.amount), 0);
      const outstanding = Math.round((serviceTotal - alreadyPaid) * 100) / 100;
      if (outstanding <= 0) {
        return { ok: false as const, error: "This appointment is already fully prepaid." };
      }
      if (amount > outstanding) {
        return { ok: false as const, error: `Deposit can't exceed the balance due of ${formatCurrency(outstanding, currencyCode)}.` };
      }

      assertPaymentOwner({ appointmentId });
      const payment = await tx.payment.create({
        data: { appointmentId, amount, method },
        select: { id: true },
      });
      return { ok: true as const, paymentId: payment.id, depositPaid: alreadyPaid + amount };
    });

    if (!outcome.ok) {
      return { success: false, error: outcome.error };
    }

    await logAudit({
      action: "APPOINTMENT_DEPOSIT_ADDED",
      entityType: "Appointment",
      entityId: appointmentId,
      salonId: authResult.salonId,
      userId: authResult.userId,
      userRole: authResult.role,
      details: { amount, method },
    });

    revalidatePath("/dashboard/appointments");
    await invalidateDashboardCache(authResult.salonId);
    return { success: true, data: { id: outcome.paymentId, depositPaid: outcome.depositPaid } };
  } catch (error) {
    console.error("Error adding appointment deposit:", error);
    return { success: false, error: "Failed to record deposit" };
  }
}

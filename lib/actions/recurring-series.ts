"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { worksCheckFor, type WorksCheck } from "@/lib/staff-hours";
import { bookingNow, holdStaffAtBranch, sameLines, sameSlices, StaffAway, StaffGone, verifyStaffProviders } from "@/lib/staff-providers";
import { putSeriesBack } from "@/lib/series-staff-rollback";
import { sameOrganizationAs } from "@/lib/org-scope";
import { busySegments, computeSegments, hasSegmentConflict, isOverlapConstraintError, type Segment } from "@/lib/appointment-segments";
import { checkAuth } from "@/lib/auth-helpers";
import {
  recurringAppointmentSchema,
  updateRecurringSeriesSchema,
  exceptionDateSchema,
  pauseSeriesSchema,
  extendSeriesSchema,
  cloneSeriesSchema,
  cancelFromDateSchema,
  RecurringAppointmentFormData,
  UpdateRecurringSeriesFormData,
  ExceptionDateFormData,
  PauseSeriesFormData,
  ExtendSeriesFormData,
  CloneSeriesFormData,
  CancelFromDateFormData,
} from "@/lib/validations/appointment";
import { z } from "zod";
import { Prisma, RecurrencePattern, RecurrenceEndType } from "@prisma/client";
import { format, isBefore, addMonths } from "date-fns";
import { TZDate } from "@date-fns/tz";
import { formatInTz } from "@/lib/utils/timezone";

// Build an instant for hours:minutes on the salon-tz calendar day of `ref`.
function salonTimeOnDay(ref: Date, hours: number, minutes: number, tz: string): Date {
  const d = new TZDate(ref, tz);
  return new Date(new TZDate(d.getFullYear(), d.getMonth(), d.getDate(), hours, minutes, 0, 0, tz).getTime());
}
// Start-of-day and the day key, both in the salon timezone.
function salonDayStart(ref: Date, tz: string): Date {
  return salonTimeOnDay(ref, 0, 0, tz);
}
// Midnight of the NEXT salon calendar day. Advancing the calendar date (TZDate normalizes the
// overflow) is DST-correct, unlike adding a fixed 24h which over/under-shoots on clock-change days.
function salonNextDayStart(ref: Date, tz: string): Date {
  const d = new TZDate(ref, tz);
  return new Date(new TZDate(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0, tz).getTime());
}
function salonDayKey(ref: Date, tz: string): string {
  return formatInTz(ref, "yyyy-MM-dd", tz);
}
import { getTimezone } from "@/lib/actions/settings";
import {
  calculateRecurringDates,
  RecurringDateConfig,
} from "@/lib/utils/recurring";
import { ActionResult } from "@/lib/types";
import { getOrganizationSalonIds } from "./branch";

// Include relations for recurring series
const recurringSeriesInclude = Prisma.validator<Prisma.RecurringAppointmentSeriesInclude>()({
  client: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
    },
  },
  service: {
    select: {
      id: true,
      name: true,
      duration: true,
      price: true,
    },
  },
  staff: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
    },
  },
  appointments: {
    select: {
      id: true,
      startTime: true,
      status: true,
      isDetachedFromSeries: true,
    },
    orderBy: { startTime: "asc" },
  },
  exceptions: {
    select: {
      id: true,
      date: true,
      reason: true,
    },
    orderBy: { date: "asc" },
  },
});

export type RecurringSeriesListItem = Prisma.RecurringAppointmentSeriesGetPayload<{
  include: typeof recurringSeriesInclude;
}>;

// Why this staff member can't take this time: "off-hours" (not working then, by their weekly hours) or
// "booked" (another booking overlaps); false when they can.
async function checkConflict(staffId: string, startTime: Date, endTime: Date, excludeId: string | undefined, salonId: string, works: WorksCheck, servedEnd: Date = endTime): Promise<false | "off-hours" | "booked"> {
  if (!(await works(staffId, startTime.getTime(), servedEnd.getTime()))) return "off-hours"; // the service must fit their hours; its buffer may run past
  // Busy at any branch of the organization is busy, and only during their own part of another booking (as for single bookings)
  return (await hasSegmentConflict(prisma, salonId, [{ staffId, startMs: startTime.getTime(), endMs: endTime.getTime() }], excludeId)) ? "booked" : false;
}
/** Does this staff member's own part of any of these bookings overlap start–end? (Not the whole booking: others may do the rest.) */
const busyIn = (rows: { startTime: Date; services: { staffId: string; duration: number; segmentEnd: Date | null }[] }[], staffId: string, start: Date, end: Date): boolean =>
  rows.some((r) => busySegments(r.startTime.getTime(), r.services).some((g) => g.staffId === staffId && g.startMs < end.getTime() && g.endMs > start.getTime()));
/** Bookings running into this day (its buffer included), not only those starting on it: none lasts over a day. */
const overlapsDay = (dayStart: Date, dayEnd: Date): Prisma.AppointmentWhereInput => ({ startTime: { gte: new Date(dayStart.getTime() - 86_400_000), lt: dayEnd }, OR: [{ endTime: { gt: dayStart } }, { services: { some: { segmentEnd: { gt: dayStart } } } }] });
const OFF_HOURS_REASON = "Staff member isn't working then";
const GONE = "The staff member no longer works at this branch"; class DateChanged extends Error {} // a date changed since the series was read (e.g. given to someone else): skipped, not moved
// Its person can't be booked here any more (removed, account switched off) mid-save: it stops; dates saved stay (others may have edited them)
const stopNewSeries = (id: string, userId: string, pattern: string, endType: string): Promise<{ success: false; error: string }> => prisma.$transaction(async (tx) => {
  const kept = await tx.appointment.count({ where: { seriesId: id } });
  await (kept === 0 ? tx.recurringAppointmentSeries.delete({ where: { id } }) : tx.recurringAppointmentSeries.update({ where: { id }, data: { occurrencesCreated: kept } }));
  if (kept > 0) await tx.recurringSeriesAuditLog.create({ data: { seriesId: id, action: "CREATED", performedBy: userId, changes: { pattern, endType, appointmentsCreated: kept, stoppedEarly: true } } }); return kept; // logged with them // counted, as a finished save would
}).then((kept) => { if (kept > 0) { revalidatePath("/dashboard/appointments"); revalidatePath("/dashboard/clients"); } // kept dates: shown straight away
  return { success: false, error: `The staff member can no longer be booked at this branch (removed from it, or their account switched off) while the series was being saved, so ${kept === 0 ? "nothing was saved" : `it stopped after ${kept === 1 ? "1 date, which was" : `${kept} dates, which were`} kept (any still with them can be given to someone else from their upcoming bookings)`}. Refresh the page and pick someone else.` };
});
const SERIES_STAFF_CHANGED = "Someone else changed this series' staff member just now, so nothing was saved. Refresh the page and try again.";
const serviceSlice = (staffId: string, start: Date, end: Date, bufferMinutes: number): Segment => ({ staffId, startMs: start.getTime(), endMs: Math.max(start.getTime(), end.getTime() - bufferMinutes * 60_000) }); // the service's own time, not the buffer (it may run into the next day)
// Saves one occurrence, holding its provider's place at the branch meanwhile (see holdStaffAtBranch). Null when saved, else why that
// date is skipped: the database refused a double-booking made since the check, or the provider can't be booked (or is off) then
const saved = (salonId: string, slices: Segment[], write: (tx: Prisma.TransactionClient) => Promise<unknown>): Promise<string | null> => // slices: who, when (checked again for time off)
  prisma.$transaction(async (tx) => { await holdStaffAtBranch(tx, slices.map((s) => s.staffId), salonId, slices); await write(tx); }).then(() => null, (e: unknown) => (isOverlapConstraintError(e) ? "Time slot conflict" : e instanceof StaffGone ? GONE : e instanceof StaffAway ? e.message : e instanceof DateChanged ? "Changed since it was read" : Promise.reject(e)));

// Log audit action
async function logAuditAction(
  seriesId: string,
  action: string,
  performedBy: string,
  changes?: Record<string, unknown>
): Promise<void> {
  await prisma.recurringSeriesAuditLog.create({
    data: {
      seriesId,
      action,
      performedBy,
      changes: changes ? (changes as Prisma.InputJsonValue) : Prisma.JsonNull,
    },
  });
}

// ============================================
// SERIES CRUD OPERATIONS
// ============================================

/**
 * Create a recurring appointment series with all pattern support
 */
export async function createRecurringSeries(
  data: RecurringAppointmentFormData
): Promise<ActionResult<{
  series: RecurringSeriesListItem;
  createdCount: number;
  skippedDates: { date: string; reason: string }[];
}>> {
  const authResult = await checkAuth("appointments:create");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = recurringAppointmentSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const validData = validationResult.data;
  const tz = await getTimezone();

  try {
    // Verify client, service, and staff exist and are active (org-scoped)
    const orgSalonIds = await getOrganizationSalonIds(authResult.salonId);
    const [client, service, staff] = await Promise.all([
      prisma.client.findFirst({ where: { id: validData.clientId, salonId: { in: orgSalonIds } }, select: { isActive: true } }),
      prisma.service.findFirst({ where: { id: validData.serviceId, salonId: { in: orgSalonIds } }, select: { duration: true, price: true, isActive: true } }),
      verifyStaffProviders([validData.staffId], authResult.salonId), // works here and takes bookings here
    ]);

    if (!client?.isActive) {
      return { success: false, error: "Client not found or inactive" };
    }
    if (!service?.isActive) {
      return { success: false, error: "Service not found or inactive" };
    }
    if (!staff.ok) return { success: false, error: staff.error };

    // Create the series
    const series = await prisma.recurringAppointmentSeries.create({
      data: {
        salonId: authResult.salonId,
        clientId: validData.clientId,
        serviceId: validData.serviceId,
        staffId: validData.staffId,
        pattern: validData.pattern,
        customWeeks: validData.pattern === "CUSTOM" ? validData.customWeeks : null,
        dayOfWeek: validData.dayOfWeek ?? 0,
        timeOfDay: validData.timeOfDay,
        specificDays: validData.pattern === "SPECIFIC_DAYS" ? validData.specificDays : [],
        nthWeek: validData.pattern === "NTH_WEEKDAY" ? validData.nthWeek : null,
        endType: validData.endType,
        endAfterCount: validData.endType === "AFTER_COUNT" ? validData.endAfterCount : null,
        endByDate: validData.endType === "BY_DATE" ? validData.endByDate : null,
        lockedPrice: validData.lockedPrice ? new Prisma.Decimal(validData.lockedPrice) : null,
        bufferMinutes: validData.bufferMinutes ?? 0,
        notes: validData.notes || null,
      },
    });

    // Calculate dates based on pattern (use user-provided startDate or default to now)
    const dateConfig: RecurringDateConfig = {
      pattern: validData.pattern,
      startDate: validData.startDate ?? new Date(),
      timeOfDay: validData.timeOfDay,
      dayOfWeek: validData.dayOfWeek ?? 0,
      customWeeks: validData.customWeeks,
      specificDays: validData.specificDays,
      nthWeek: validData.nthWeek,
      endType: validData.endType,
      endAfterCount: validData.endAfterCount,
      endByDate: validData.endByDate,
      exceptionDates: [],
      timeZone: tz,
    };

    const dates = calculateRecurringDates(dateConfig);

    // Create appointments for each date (checking working hours too)
    const works = worksCheckFor(authResult.salonId, validData.bufferMinutes ?? 0);
    const skippedDates: { date: string; reason: string }[] = [];
    let createdCount = 0;
    const serviceDuration = service.duration + (validData.bufferMinutes ?? 0);

    // Build lookup maps for user conflict resolution choices. Key by the salon-tz
    // calendar day so generated occurrences and user-picked dates match regardless of
    // the server's timezone.
    const userSkipDates = new Set(
      (validData.skipDates ?? []).map(d => salonDayKey(new Date(d), tz))
    );
    const alternativesByDate = new Map(
      (validData.selectedAlternatives ?? []).map(alt => [
        salonDayKey(new Date(alt.originalDate), tz),
        alt.alternative,
      ])
    );

    for (const date of dates) {
      const dateKey = salonDayKey(date, tz);

      // Check if user explicitly chose to skip this date
      if (userSkipDates.has(dateKey)) {
        skippedDates.push({
          date: formatInTz(date, "MMM d, yyyy", tz),
          reason: "Skipped by user",
        });
        continue;
      }

      // Check if user selected an alternative for this date
      const alternative = alternativesByDate.get(dateKey);
      if (alternative) {
        // Use the alternative time/staff
        const altStartTime = new Date(alternative.startTime);
        const altEndTime = new Date(altStartTime.getTime() + serviceDuration * 60_000); // from the service's own length (and buffer), not the end sent
        const altStaffId = alternative.staffId;

        // Verify the alternative person can be booked here, and the slot is still available
        const altHasConflict = !(await verifyStaffProviders([altStaffId], authResult.salonId)).ok || await checkConflict(altStaffId, altStartTime, altEndTime, undefined, authResult.salonId, works);
        if (altHasConflict) {
          skippedDates.push({
            date: formatInTz(date, "MMM d, yyyy", tz),
            reason: "Alternative slot no longer available",
          });
          continue;
        }

        const skip = await saved(authResult.salonId, [serviceSlice(altStaffId, altStartTime, altEndTime, validData.bufferMinutes ?? 0)], (tx) => tx.appointment.create({
          data: {
            salonId: authResult.salonId,
            clientId: validData.clientId,
            startTime: altStartTime,
            endTime: altEndTime,
            notes: validData.notes || null,
            status: "SCHEDULED",
            seriesId: series.id,
            services: {
              create: [{
                salonId: authResult.salonId,
                serviceId: validData.serviceId,
                staffId: altStaffId,
                // Preserve the series' locked-in price; only fall back to catalog price if none.
                price: validData.lockedPrice ?? service.price,
                duration: service.duration,
                order: 0,
                // Busy window for the DB overlap constraint (single-service series).
                segmentStart: altStartTime,
                segmentEnd: altEndTime,
                active: true,
              }],
            },
          },
        })); if (skip === GONE && altStaffId === validData.staffId) return stopNewSeries(series.id, authResult.userId, validData.pattern, validData.endType); // the series' own person gone: stop
        if (skip) { skippedDates.push({ date: formatInTz(date, "MMM d, yyyy", tz), reason: skip }); continue; } // another person gone: only this date
        createdCount++;
        continue;
      }

      // Normal flow - use original time
      const startTime = date;
      const endTime = new Date(startTime);
      endTime.setMinutes(endTime.getMinutes() + serviceDuration);

      // Check for conflicts
      const hasConflict = await checkConflict(validData.staffId, startTime, endTime, undefined, authResult.salonId, works);

      if (hasConflict) {
        skippedDates.push({
          date: formatInTz(date, "MMM d, yyyy", tz),
          reason: hasConflict === "off-hours" ? (await works.why(validData.staffId, startTime.getTime(), endTime.getTime())) ?? OFF_HOURS_REASON : "Time slot conflict",
        });
        continue;
      }

      const skip = await saved(authResult.salonId, [serviceSlice(validData.staffId, startTime, endTime, validData.bufferMinutes ?? 0)], (tx) => tx.appointment.create({
        data: {
          salonId: authResult.salonId,
          clientId: validData.clientId,
          startTime,
          endTime,
          notes: validData.notes || null,
          status: "SCHEDULED",
          seriesId: series.id,
          services: {
            create: [{
              salonId: authResult.salonId,
              serviceId: validData.serviceId,
              staffId: validData.staffId,
              // Preserve the series' locked-in price; only fall back to catalog price if none.
              price: validData.lockedPrice ?? service.price,
              duration: service.duration,
              order: 0,
              // Busy window for the DB overlap constraint (single-service series).
              segmentStart: startTime,
              segmentEnd: endTime,
              active: true,
            }],
          },
        },
      })); if (skip === GONE) return stopNewSeries(series.id, authResult.userId, validData.pattern, validData.endType); if (skip) { skippedDates.push({ date: formatInTz(date, "MMM d, yyyy", tz), reason: skip }); continue; }
      createdCount++;
    }

    // Update occurrences created count
    await prisma.recurringAppointmentSeries.update({ where: { id: series.id }, data: { occurrencesCreated: createdCount } });

    // Log audit
    await logAuditAction(series.id, "CREATED", authResult.userId, {
      pattern: validData.pattern,
      endType: validData.endType,
      appointmentsCreated: createdCount,
      skippedCount: skippedDates.length,
    });

    // Refetch series with appointments
    const updatedSeries = await prisma.recurringAppointmentSeries.findUnique({
      where: { id: series.id },
      include: recurringSeriesInclude,
    });

    revalidatePath("/dashboard/appointments");
    revalidatePath("/dashboard/clients");

    return { success: true, data: { series: updatedSeries!, createdCount, skippedDates } };
  } catch (error) {
    console.error("Error creating recurring series:", error);
    return { success: false, error: "Failed to create recurring series" };
  }
}

/**
 * Get recurring series (optionally filter by client)
 */
export async function getRecurringSeries(params?: {
  clientId?: string;
  activeOnly?: boolean;
  includePaused?: boolean;
}): Promise<ActionResult<RecurringSeriesListItem[]>> {
  const authResult = await checkAuth("appointments:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const { clientId, activeOnly = true, includePaused = true } = params || {};

  try {
    const series = await prisma.recurringAppointmentSeries.findMany({
      where: {
        salonId: authResult.salonId,
        ...(clientId && { clientId }),
        ...(activeOnly && { isActive: true }),
        ...(!includePaused && { isPaused: false }),
      },
      include: recurringSeriesInclude,
      orderBy: { createdAt: "desc" },
    });

    return { success: true, data: series };
  } catch (error) {
    console.error("Error fetching recurring series:", error);
    return { success: false, error: "Failed to fetch recurring series" };
  }
}

/**
 * Get single recurring series by ID
 */
export async function getRecurringSeriesById(id: string): Promise<ActionResult<RecurringSeriesListItem>> {
  const authResult = await checkAuth("appointments:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    const series = await prisma.recurringAppointmentSeries.findFirst({
      where: { id, salonId: authResult.salonId },
      include: recurringSeriesInclude,
    });

    if (!series) {
      return { success: false, error: "Recurring series not found" };
    }

    return { success: true, data: series };
  } catch (error) {
    console.error("Error fetching recurring series:", error);
    return { success: false, error: "Failed to fetch recurring series" };
  }
}

/**
 * Update series configuration (not individual appointments)
 */
export async function updateRecurringSeries(
  seriesId: string,
  data: UpdateRecurringSeriesFormData,
  staffWas?: string // who the series was with when the caller read it: changed since, nothing is saved
): Promise<ActionResult<RecurringSeriesListItem>> {
  const authResult = await checkAuth("appointments:update");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = updateRecurringSeriesSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  let staffGuarded = false; // the write lands only over the person it was read with
  try {
    const series = await prisma.recurringAppointmentSeries.findFirst({
      where: { id: seriesId, salonId: authResult.salonId },
    });

    if (!series) return { success: false, error: "Recurring series not found" };
    if (!series.isActive) return { success: false, error: "Cannot update cancelled series" };
    if (staffWas !== undefined && !z.string().min(1).safeParse(staffWas).success) return { success: false, error: "Invalid request" };
    if (staffWas !== undefined && series.staffId !== staffWas) return { success: false, error: SERIES_STAFF_CHANGED };

    const { staffId, timeOfDay, notes, bufferMinutes } = validationResult.data;

    const updateData: Prisma.RecurringAppointmentSeriesUpdateInput = {};
    const changes: Record<string, unknown> = {};

    if (staffId && staffId !== series.staffId) {
      const check = await verifyStaffProviders([staffId], authResult.salonId);
      if (!check.ok) return { success: false, error: check.error };
      updateData.staff = { connect: { id: staffId } };
      changes.staffId = { from: series.staffId, to: staffId };
    }
    if (timeOfDay && timeOfDay !== series.timeOfDay) {
      updateData.timeOfDay = timeOfDay;
      changes.timeOfDay = { from: series.timeOfDay, to: timeOfDay };
    }
    if (notes !== undefined) {
      updateData.notes = notes || null;
      changes.notes = { from: series.notes, to: notes };
    }
    if (bufferMinutes !== undefined && bufferMinutes !== series.bufferMinutes) {
      updateData.bufferMinutes = bufferMinutes;
      changes.bufferMinutes = { from: series.bufferMinutes, to: bufferMinutes };
    }

    // A new person only over the one it was read with: someone else's choice made since isn't overwritten
    staffGuarded = Boolean(changes.staffId) || staffWas !== undefined; // also when only checked against: a change since isn't saved over
    const updatedSeries = await prisma.recurringAppointmentSeries.update({ where: { id: seriesId, ...(staffGuarded ? { staffId: series.staffId } : {}) }, data: updateData, include: recurringSeriesInclude });
    if (Object.keys(changes).length > 0) await logAuditAction(seriesId, "UPDATED", authResult.userId, changes);

    revalidatePath("/dashboard/appointments");
    revalidatePath("/dashboard/clients");

    return { success: true, data: updatedSeries };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") return { success: false, error: staffGuarded ? SERIES_STAFF_CHANGED : "Recurring series not found" };
    console.error("Error updating recurring series:", error);
    return { success: false, error: "Failed to update recurring series" };
  }
}

/**
 * Update all future appointments in a series
 */
export async function updateSeriesAppointments(
  seriesId: string,
  data: UpdateRecurringSeriesFormData
): Promise<ActionResult<{ updatedCount: number; skippedDueToConflict: string[] }>> {
  const authResult = await checkAuth("appointments:update");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = updateRecurringSeriesSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { staffId, timeOfDay, notes, bufferMinutes } = validationResult.data;
  const tz = await getTimezone();

  try {
    const series = await prisma.recurringAppointmentSeries.findFirst({
      where: { id: seriesId, salonId: authResult.salonId },
      include: {
        service: { select: { duration: true } },
        appointments: {
          where: {
            startTime: { gte: new Date() },
            status: { notIn: ["COMPLETED", "CANCELLED", "NO_SHOW"] },
            isDetachedFromSeries: false,
          },
          // Who does each part now (one may have been changed alone), and when
          include: { services: { orderBy: { order: "asc" }, select: { id: true, staffId: true, duration: true, segmentStart: true, segmentEnd: true } } },
        },
      },
    });

    if (!series) {
      return { success: false, error: "Recurring series not found" };
    }
    // The person asked for must work here and take bookings here, even the series' own (some occurrences may
    // have gone to someone else, and the series' person may since have left)
    const check = staffId ? await verifyStaffProviders([staffId], authResult.salonId) : { ok: true as const };
    if (!check.ok) return { success: false, error: check.error };

    if (!series.isActive) {
      return { success: false, error: "This recurring series has been cancelled" };
    }

    const seriesSaved = await updateRecurringSeries(seriesId, data, series.staffId); // the series first (only over who it was read with, the one put back below if this stops); refused (its person stopped taking bookings meanwhile): change nothing else
    if (!seriesSaved.success) return { success: false, error: seriesSaved.error };

    // Update future appointments (use new bufferMinutes if provided, otherwise use existing)
    let updatedCount = 0, gone = false; // gone: the person picked was found removed partway
    const skippedDueToConflict: string[] = [];
    const works = worksCheckFor(authResult.salonId); // each part's own service time must fit their hours (a stored end may or may not hold a buffer)
    const serviceDuration = series.service.duration + (bufferMinutes ?? series.bufferMinutes);

    for (const appointment of series.appointments) {
      const appointmentUpdateData: Prisma.AppointmentUpdateInput = {};

      // Resolve the FINAL staff/time target for this occurrence before touching anything: the new person, or
      // whoever is on this occurrence now (it may have been given to someone else on its own)
      const before = appointment.services.map((sv) => sv.staffId);
      const targetStaffId = staffId || before[0] || series.staffId;
      let targetStart = appointment.startTime;
      let targetEnd = appointment.endTime;
      if (timeOfDay) {
        const { hours, minutes } = parseTimeOfDay(timeOfDay);
        // Keep the appointment's (salon) day, apply the new time in the salon timezone.
        targetStart = salonTimeOnDay(appointment.startTime, hours, minutes, tz);
        targetEnd = new Date(targetStart.getTime() + serviceDuration * 60 * 1000);
      }

      // A staff and/or time change is validated as ONE unit against the final combination and
      // applied all-or-nothing. This also closes the gap where a staff-only change was applied
      // without ever checking whether the new provider was free.
      // Only an occurrence whose person actually changes counts as a staff change (and is checked for their hours)
      const staffChanging = Boolean(staffId) && before.some((id) => id !== staffId);
      const staffOrTimeChanging = staffChanging || Boolean(timeOfDay);
      // A lone part spans the booking (its buffer included); with more, each keeps its own busy window, moved as far as the booking moves
      const shift = targetStart.getTime() - appointment.startTime.getTime(), alone = appointment.services.length === 1;
      if (!alone) targetEnd = new Date(appointment.endTime.getTime() + shift); // the series' length is for its own single service
      const parts = appointment.services.map((sv) => ({ id: sv.id, staffId: staffChanging ? targetStaffId : sv.staffId, duration: sv.duration,
        start: alone ? targetStart : new Date((sv.segmentStart ?? appointment.startTime).getTime() + shift), end: alone ? targetEnd : new Date((sv.segmentEnd ?? appointment.endTime).getTime() + shift) }));
      if (staffOrTimeChanging) {
        let hasConflict: Awaited<ReturnType<typeof checkConflict>> = false;
        for (const pt of parts) hasConflict ||= await checkConflict(pt.staffId, pt.start, pt.end, appointment.id, authResult.salonId, works, new Date(Math.min(pt.end.getTime(), pt.start.getTime() + pt.duration * 60_000)));

        if (hasConflict) {
          // Skip the whole staff+time change for this occurrence (notes may still apply below).
          skippedDueToConflict.push(formatInTz(appointment.startTime, "MMM d, yyyy", tz));
        } else {
          // The (single) service line: a new provider, and/or its busy window moved with the time, which the
          // database's double-booking rule reads
          appointmentUpdateData.services = { update: parts.map((pt) => ({ where: { id: pt.id }, data: { ...(staffChanging && { staffId: pt.staffId }), ...(timeOfDay && { segmentStart: pt.start, segmentEnd: pt.end }) } })) };
          if (timeOfDay) {
            appointmentUpdateData.startTime = targetStart;
            appointmentUpdateData.endTime = targetEnd;
          }
        }
      }

      if (notes !== undefined) {
        appointmentUpdateData.notes = notes || null;
      }

      if (Object.keys(appointmentUpdateData).length > 0) {
        // Moving it (another person or time): each part's person held and checked again for time off; a notes-only change holds no one
        const moving = appointmentUpdateData.services ? parts.map((pt) => ({ staffId: pt.staffId, startMs: pt.start.getTime(), endMs: Math.min(pt.end.getTime(), pt.start.getTime() + pt.duration * 60_000) })) : [];
        const skip = await saved(authResult.salonId, moving, async (tx) => { // as it is now: moved since it was read (e.g. given to someone else, or its lines replaced), skipped
          const now = await bookingNow(tx, appointment.id, [targetStaffId]); if (appointmentUpdateData.services && (!now || now.closed || now.status === "NO_SHOW" || !sameSlices(now.slices, computeSegments(appointment.startTime.getTime(), appointment.services)) || !sameLines(now.lineIds, appointment.services))) throw new DateChanged();
          return tx.appointment.update({ where: { id: appointment.id }, data: { ...appointmentUpdateData, ...(staffChanging && appointmentUpdateData.services && { pastStaffIds: now?.pastStaffIds ?? undefined }) } }); // with who had it, so it can be given back
        }); if (skip === GONE && staffChanging) { gone = true; break; } // the person picked was found removed: stop here (the changes saved stay); else only this date (its person can't be booked) is skipped
        if (skip) { skippedDueToConflict.push(formatInTz(appointment.startTime, "MMM d, yyyy", tz)); continue; }
        updatedCount++;
      }
    }

    // Stopped early: the series back to its person, if they can still be booked here (else the reply says to pick someone)
    const putBack = gone && staffId ? await putSeriesBack(seriesId, series.staffId, staffId, authResult.salonId) : true;
    await logAuditAction(seriesId, "APPOINTMENTS_UPDATED", authResult.userId, {
      updatedCount,
      changes: { staffId, timeOfDay, notes },
      ...(gone && { stoppedEarly: "staff member removed from the branch" }), // the bookings changed before it are logged too
    });
    revalidatePath("/dashboard/appointments");
    revalidatePath("/dashboard/clients");
    if (gone) return { success: false, error: `${new StaffGone().message}${updatedCount ? ` ${updatedCount === 1 ? "1 booking was" : `${updatedCount} bookings were`} already changed.` : ""}${timeOfDay !== undefined || notes !== undefined || bufferMinutes !== undefined ? " The series' other changes were saved." : ""}${putBack ? "" : " Pick someone else for the series too."}` };

    return { success: true, data: { updatedCount, skippedDueToConflict } };
  } catch (error) {
    console.error("Error updating series appointments:", error);
    return { success: false, error: "Failed to update series appointments" };
  }
}

// Helper function
function parseTimeOfDay(timeOfDay: string): { hours: number; minutes: number } {
  const [hours, minutes] = timeOfDay.split(":").map(Number);
  return { hours: hours || 0, minutes: minutes || 0 };
}

/**
 * Cancel a recurring series and all future appointments
 */
export async function cancelRecurringSeries(seriesId: string): Promise<ActionResult<{ cancelledCount: number }>> {
  const authResult = await checkAuth("appointments:cancel");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    const series = await prisma.recurringAppointmentSeries.findFirst({
      where: { id: seriesId, salonId: authResult.salonId },
    });

    if (!series) {
      return { success: false, error: "Recurring series not found" };
    }

    if (!series.isActive) {
      return { success: false, error: "This recurring series is already cancelled" };
    }

    // Cancel all future appointments in the series
    const result = await prisma.appointment.updateMany({
      where: {
        seriesId,
        startTime: { gte: new Date() },
        status: { notIn: ["COMPLETED", "CANCELLED", "NO_SHOW"] },
      },
      data: { status: "CANCELLED" },
    });

    // Free those providers' slots: mark the cancelled appointments' service rows inactive so they
    // drop out of the DB overlap constraint (updateMany can't nest, so do it as a sibling write).
    await prisma.appointmentService.updateMany({
      where: { appointment: { seriesId, status: "CANCELLED" } },
      data: { active: false },
    });

    // Mark the series as inactive
    await prisma.recurringAppointmentSeries.update({
      where: { id: seriesId },
      data: { isActive: false },
    });

    await logAuditAction(seriesId, "CANCELLED", authResult.userId, {
      cancelledAppointments: result.count,
    });

    revalidatePath("/dashboard/appointments");
    revalidatePath("/dashboard/clients");

    return { success: true, data: { cancelledCount: result.count } };
  } catch (error) {
    console.error("Error cancelling recurring series:", error);
    return { success: false, error: "Failed to cancel recurring series" };
  }
}

// ============================================
// PAUSE / RESUME
// ============================================

/**
 * Pause a recurring series
 */
export async function pauseSeries(
  data: PauseSeriesFormData
): Promise<ActionResult<RecurringSeriesListItem>> {
  const authResult = await checkAuth("appointments:update");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = pauseSeriesSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { seriesId, pausedUntil } = validationResult.data;

  try {
    const series = await prisma.recurringAppointmentSeries.findFirst({
      where: { id: seriesId, salonId: authResult.salonId },
    });

    if (!series) {
      return { success: false, error: "Recurring series not found" };
    }

    if (!series.isActive) {
      return { success: false, error: "Cannot pause a cancelled series" };
    }

    if (series.isPaused) {
      return { success: false, error: "Series is already paused" };
    }

    const updatedSeries = await prisma.recurringAppointmentSeries.update({
      where: { id: seriesId },
      data: {
        isPaused: true,
        pausedAt: new Date(),
        pausedUntil: pausedUntil || null,
      },
      include: recurringSeriesInclude,
    });

    await logAuditAction(seriesId, "PAUSED", authResult.userId, {
      pausedUntil: pausedUntil ? format(pausedUntil, "yyyy-MM-dd") : null,
    });

    revalidatePath("/dashboard/appointments");
    revalidatePath("/dashboard/clients");

    return { success: true, data: updatedSeries };
  } catch (error) {
    console.error("Error pausing series:", error);
    return { success: false, error: "Failed to pause series" };
  }
}

/**
 * Resume a paused recurring series
 */
export async function resumeSeries(seriesId: string): Promise<ActionResult<RecurringSeriesListItem>> {
  const authResult = await checkAuth("appointments:update");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    const series = await prisma.recurringAppointmentSeries.findFirst({
      where: { id: seriesId, salonId: authResult.salonId },
    });

    if (!series) {
      return { success: false, error: "Recurring series not found" };
    }

    if (!series.isActive) {
      return { success: false, error: "Cannot resume a cancelled series" };
    }

    if (!series.isPaused) {
      return { success: false, error: "Series is not paused" };
    }

    const updatedSeries = await prisma.recurringAppointmentSeries.update({
      where: { id: seriesId },
      data: {
        isPaused: false,
        pausedAt: null,
        pausedUntil: null,
      },
      include: recurringSeriesInclude,
    });

    await logAuditAction(seriesId, "RESUMED", authResult.userId);

    revalidatePath("/dashboard/appointments");
    revalidatePath("/dashboard/clients");

    return { success: true, data: updatedSeries };
  } catch (error) {
    console.error("Error resuming series:", error);
    return { success: false, error: "Failed to resume series" };
  }
}

// ============================================
// EXTEND / CLONE
// ============================================

/**
 * Generate more appointments for a series
 */
export async function extendSeries(
  data: ExtendSeriesFormData
): Promise<ActionResult<{ createdCount: number; skippedDates: string[] }>> {
  const authResult = await checkAuth("appointments:create");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = extendSeriesSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { seriesId, additionalMonths } = validationResult.data;
  const tz = await getTimezone();

  try {
    const series = await prisma.recurringAppointmentSeries.findFirst({
      where: { id: seriesId, salonId: authResult.salonId },
      include: {
        service: { select: { duration: true, price: true } },
        appointments: {
          select: { startTime: true },
          orderBy: { startTime: "desc" },
          take: 1,
        },
        exceptions: {
          select: { date: true },
        },
      },
    });

    if (!series) {
      return { success: false, error: "Recurring series not found" };
    }

    if (!series.isActive) {
      return { success: false, error: "Cannot extend a cancelled series" };
    }

    if (series.isPaused) {
      return { success: false, error: "Cannot extend a paused series" };
    }
    // New dates need someone who still works here and takes bookings here
    if (!(await verifyStaffProviders([series.staffId], authResult.salonId)).ok) return { success: false, error: "This series' staff member can no longer take bookings. Change the series' staff member first." };

    // Check end conditions
    if (series.endType === "AFTER_COUNT" && series.endAfterCount) {
      if (series.occurrencesCreated >= series.endAfterCount) {
        return { success: false, error: "Series has reached its occurrence limit" };
      }
    }

    if (series.endType === "BY_DATE" && series.endByDate) {
      if (isBefore(series.endByDate, new Date())) {
        return { success: false, error: "Series has passed its end date" };
      }
    }

    // Find the last appointment date
    const lastAppointment = series.appointments[0];
    const startFrom = lastAppointment
      ? new Date(lastAppointment.startTime)
      : new Date();

    // Calculate dates (extend from last appointment, not from "now")
    const exceptionDates = series.exceptions.map((e) => new Date(e.date));
    const endDate = addMonths(startFrom, additionalMonths);

    const dateConfig: RecurringDateConfig = {
      pattern: series.pattern,
      startDate: startFrom,
      timeOfDay: series.timeOfDay,
      dayOfWeek: series.dayOfWeek,
      customWeeks: series.customWeeks,
      specificDays: series.specificDays,
      nthWeek: series.nthWeek,
      endType: series.endType === "NEVER" ? "BY_DATE" : series.endType,
      endAfterCount: series.endType === "AFTER_COUNT"
        ? (series.endAfterCount || 0) - series.occurrencesCreated
        : undefined,
      endByDate: series.endType === "BY_DATE" ? series.endByDate : endDate,
      exceptionDates,
      timeZone: tz,
    };

    const dates = calculateRecurringDates(dateConfig);

    const skippedDates: string[] = [];
    let createdCount = 0, gone = false; // gone: the series' person was found removed partway (dates saved before it stay)
    const works = worksCheckFor(authResult.salonId, series.bufferMinutes);
    const serviceDuration = series.service.duration + series.bufferMinutes;

    for (const date of dates) {
      // Skip if appointment already exists for this date
      const existingForDate = await prisma.appointment.findFirst({
        where: {
          salonId: authResult.salonId,
          seriesId,
          startTime: {
            gte: salonDayStart(date, tz),
            lt: salonNextDayStart(date, tz),
          },
        },
      });

      if (existingForDate) continue;

      const startTime = date;
      const endTime = new Date(startTime);
      endTime.setMinutes(endTime.getMinutes() + serviceDuration);

      // Check for conflicts
      const hasConflict = await checkConflict(series.staffId, startTime, endTime, undefined, authResult.salonId, works);

      if (hasConflict) {
        skippedDates.push(formatInTz(date, "MMM d, yyyy", tz));
        continue;
      }

      const skip = await saved(series.salonId, [serviceSlice(series.staffId, startTime, endTime, series.bufferMinutes)], (tx) => tx.appointment.create({
        data: {
          salonId: series.salonId,
          clientId: series.clientId,
          startTime,
          endTime,
          notes: series.notes,
          status: "SCHEDULED",
          seriesId: series.id,
          services: {
            create: [{
              salonId: series.salonId,
              serviceId: series.serviceId,
              staffId: series.staffId,
              // Preserve the series' locked-in price; only fall back to catalog price if none.
              price: series.lockedPrice ?? series.service.price,
              duration: series.service.duration,
              order: 0,
              // Busy window for the DB overlap constraint (single-service series).
              segmentStart: startTime,
              segmentEnd: endTime,
              active: true,
            }],
          },
        },
      })); if (skip === GONE) { gone = true; break; } if (skip) { skippedDates.push(formatInTz(date, "MMM d, yyyy", tz)); continue; }
      createdCount++;
    }

    // Update occurrences count
    await prisma.recurringAppointmentSeries.update({
      where: { id: seriesId },
      data: { occurrencesCreated: series.occurrencesCreated + createdCount },
    }); // ...counting the dates saved before stopping, so "end after N" stays right

    await logAuditAction(seriesId, "EXTENDED", authResult.userId, {
      additionalMonths,
      appointmentsCreated: createdCount,
      skippedCount: skippedDates.length,
      ...(gone && { stoppedEarly: "staff member removed from the branch" }), // the dates saved before it are logged too
    });
    if (gone) { revalidatePath("/dashboard/appointments"); return { success: false, error: `${new StaffGone().message}${createdCount ? ` ${createdCount === 1 ? "1 new date was" : `${createdCount} new dates were`} added before that.` : ""}` }; }

    revalidatePath("/dashboard/appointments");

    return { success: true, data: { createdCount, skippedDates } };
  } catch (error) {
    console.error("Error extending series:", error);
    return { success: false, error: "Failed to extend series" };
  }
}

/**
 * Clone a series (copy to same or different client)
 */
export async function cloneSeries(
  data: CloneSeriesFormData
): Promise<ActionResult<RecurringSeriesListItem>> {
  const authResult = await checkAuth("appointments:create");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = cloneSeriesSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { seriesId, newClientId, newStaffId, newTimeOfDay } = validationResult.data;

  try {
    const originalSeries = await prisma.recurringAppointmentSeries.findFirst({
      where: { id: seriesId, salonId: authResult.salonId },
    });

    if (!originalSeries) {
      return { success: false, error: "Original series not found" };
    }

    // Create new series based on original
    const newSeriesData: RecurringAppointmentFormData = {
      clientId: newClientId || originalSeries.clientId,
      serviceId: originalSeries.serviceId,
      staffId: newStaffId || originalSeries.staffId,
      pattern: originalSeries.pattern,
      timeOfDay: newTimeOfDay || originalSeries.timeOfDay,
      dayOfWeek: originalSeries.dayOfWeek,
      customWeeks: originalSeries.customWeeks || undefined,
      specificDays: originalSeries.specificDays,
      nthWeek: originalSeries.nthWeek || undefined,
      endType: originalSeries.endType,
      endAfterCount: originalSeries.endAfterCount || undefined,
      endByDate: originalSeries.endByDate || undefined,
      lockedPrice: originalSeries.lockedPrice ? Number(originalSeries.lockedPrice) : undefined,
      bufferMinutes: originalSeries.bufferMinutes,
      notes: originalSeries.notes || undefined,
    };

    const result = await createRecurringSeries(newSeriesData);

    if (!result.success) {
      return { success: false, error: result.error };
    }

    await logAuditAction(seriesId, "CLONED", authResult.userId, {
      newSeriesId: result.data.series.id,
      newClientId: newClientId || "same",
      newStaffId: newStaffId || "same",
    });

    return { success: true, data: result.data.series };
  } catch (error) {
    console.error("Error cloning series:", error);
    return { success: false, error: "Failed to clone series" };
  }
}

// ============================================
// EXCEPTION DATES
// ============================================

/**
 * Add an exception date to skip
 */
export async function addExceptionDate(
  data: ExceptionDateFormData
): Promise<ActionResult<{ id: string }>> {
  const authResult = await checkAuth("appointments:update");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = exceptionDateSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { seriesId, date, reason } = validationResult.data;
  const tz = await getTimezone();

  try {
    const series = await prisma.recurringAppointmentSeries.findFirst({
      where: { id: seriesId, salonId: authResult.salonId },
    });

    if (!series) {
      return { success: false, error: "Recurring series not found" };
    }

    if (!series.isActive) {
      return { success: false, error: "Cannot add exception to cancelled series" };
    }

    // Check if exception already exists
    const existing = await prisma.recurringSeriesException.findUnique({
      where: {
        seriesId_date: {
          seriesId,
          date: salonDayStart(date, tz),
        },
      },
    });

    if (existing) {
      return { success: false, error: "Exception date already exists" };
    }

    const exception = await prisma.recurringSeriesException.create({
      data: {
        seriesId,
        date: salonDayStart(date, tz),
        reason: reason || null,
      },
    });

    // Cancel any existing appointment on this date
    await prisma.appointment.updateMany({
      where: {
        seriesId,
        startTime: {
          gte: salonDayStart(date, tz),
          lt: salonNextDayStart(date, tz),
        },
        status: { notIn: ["COMPLETED", "CANCELLED", "NO_SHOW"] },
      },
      data: { status: "CANCELLED" },
    });

    await logAuditAction(seriesId, "EXCEPTION_ADDED", authResult.userId, {
      date: format(date, "yyyy-MM-dd"),
      reason,
    });

    revalidatePath("/dashboard/appointments");
    revalidatePath("/dashboard/clients");

    return { success: true, data: { id: exception.id } };
  } catch (error) {
    console.error("Error adding exception date:", error);
    return { success: false, error: "Failed to add exception date" };
  }
}

/**
 * Remove an exception date
 */
export async function removeExceptionDate(exceptionId: string): Promise<ActionResult<void>> {
  const authResult = await checkAuth("appointments:update");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    const exception = await prisma.recurringSeriesException.findFirst({
      where: { id: exceptionId, series: { salonId: authResult.salonId } },
      include: { series: true },
    });

    if (!exception) {
      return { success: false, error: "Exception not found" };
    }

    await prisma.recurringSeriesException.delete({
      where: { id: exceptionId },
    });

    await logAuditAction(exception.seriesId, "EXCEPTION_REMOVED", authResult.userId, {
      date: format(exception.date, "yyyy-MM-dd"),
      reason: exception.reason,
    });

    revalidatePath("/dashboard/appointments");
    revalidatePath("/dashboard/clients");

    return { success: true, data: undefined };
  } catch (error) {
    console.error("Error removing exception date:", error);
    return { success: false, error: "Failed to remove exception date" };
  }
}

/**
 * Get exception dates for a series
 */
export async function getExceptionDates(seriesId: string): Promise<ActionResult<{
  id: string;
  date: Date;
  reason: string | null;
}[]>> {
  const authResult = await checkAuth("appointments:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    const exceptions = await prisma.recurringSeriesException.findMany({
      where: { seriesId, series: { salonId: authResult.salonId } },
      orderBy: { date: "asc" },
    });

    return { success: true, data: exceptions };
  } catch (error) {
    console.error("Error fetching exception dates:", error);
    return { success: false, error: "Failed to fetch exception dates" };
  }
}

// ============================================
// OCCURRENCE MANAGEMENT
// ============================================

/**
 * Detach an appointment from its series (edit single occurrence)
 */
export async function detachOccurrence(appointmentId: string): Promise<ActionResult<void>> {
  const authResult = await checkAuth("appointments:update");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    const appointment = await prisma.appointment.findFirst({
      where: { id: appointmentId, salonId: authResult.salonId },
      include: { series: true },
    });

    if (!appointment) {
      return { success: false, error: "Appointment not found" };
    }

    if (!appointment.seriesId) {
      return { success: false, error: "Appointment is not part of a series" };
    }

    if (appointment.isDetachedFromSeries) {
      return { success: false, error: "Appointment is already detached from series" };
    }

    await prisma.appointment.update({
      where: { id: appointmentId },
      data: { isDetachedFromSeries: true },
    });

    await logAuditAction(appointment.seriesId, "OCCURRENCE_DETACHED", authResult.userId, {
      appointmentId,
      date: format(appointment.startTime, "yyyy-MM-dd"),
    });

    revalidatePath("/dashboard/appointments");

    return { success: true, data: undefined };
  } catch (error) {
    console.error("Error detaching occurrence:", error);
    return { success: false, error: "Failed to detach occurrence" };
  }
}

/**
 * Cancel all appointments from a specific date forward
 */
export async function cancelFromDate(
  data: CancelFromDateFormData
): Promise<ActionResult<{ cancelledCount: number }>> {
  const authResult = await checkAuth("appointments:cancel");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = cancelFromDateSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { seriesId, fromDate } = validationResult.data;
  const tz = await getTimezone();

  try {
    const series = await prisma.recurringAppointmentSeries.findFirst({
      where: { id: seriesId, salonId: authResult.salonId },
    });

    if (!series) {
      return { success: false, error: "Recurring series not found" };
    }

    const result = await prisma.appointment.updateMany({
      where: {
        seriesId,
        startTime: { gte: salonDayStart(fromDate, tz) },
        status: { notIn: ["COMPLETED", "CANCELLED", "NO_SHOW"] },
      },
      data: { status: "CANCELLED" },
    });

    await logAuditAction(seriesId, "CANCELLED_FROM_DATE", authResult.userId, {
      fromDate: formatInTz(fromDate, "yyyy-MM-dd", tz),
      cancelledCount: result.count,
    });

    revalidatePath("/dashboard/appointments");
    revalidatePath("/dashboard/clients");

    return { success: true, data: { cancelledCount: result.count } };
  } catch (error) {
    console.error("Error cancelling from date:", error);
    return { success: false, error: "Failed to cancel appointments" };
  }
}

// ============================================
// PREVIEW DATES (for form preview)
// ============================================

export interface PreviewDatesParams {
  pattern: RecurrencePattern;
  startDate: Date;
  timeOfDay: string;
  dayOfWeek: number;
  customWeeks?: number;
  specificDays?: number[];
  nthWeek?: number;
  endType: RecurrenceEndType;
  endAfterCount?: number;
  endByDate?: Date;
  maxPreviewCount?: number;
  timeZone?: string;
}

/**
 * Get preview dates for recurring appointments using the same logic as actual creation.
 * This ensures preview matches what will actually be created.
 */
export async function getRecurringPreviewDates(
  params: PreviewDatesParams
): Promise<ActionResult<{ dates: Date[] }>> {
  // No auth required for preview - it's just date calculation
  // The actual creation will have proper auth checks

  const {
    pattern,
    startDate,
    timeOfDay,
    dayOfWeek,
    customWeeks,
    specificDays,
    nthWeek,
    endType,
    endAfterCount,
    endByDate,
    maxPreviewCount = 6, // Show max 6 dates in preview
    timeZone,
  } = params;

  try {
    const dateConfig: RecurringDateConfig = {
      pattern,
      startDate: new Date(startDate),
      timeOfDay,
      dayOfWeek,
      customWeeks,
      specificDays,
      nthWeek,
      endType,
      endAfterCount: endType === "AFTER_COUNT"
        ? Math.min(endAfterCount || 6, maxPreviewCount)
        : undefined,
      endByDate: endType === "BY_DATE" ? endByDate : undefined,
      exceptionDates: [],
      maxDates: maxPreviewCount,
      timeZone: timeZone || "UTC",
    };

    const dates = calculateRecurringDates(dateConfig);

    return { success: true, data: { dates: dates.slice(0, maxPreviewCount) } };
  } catch (error) {
    console.error("Error calculating preview dates:", error);
    return { success: false, error: "Failed to calculate preview dates" };
  }
}

// ============================================
// CONFLICT RESOLUTION
// ============================================

export interface ConflictPreview {
  date: Date;
  reason: string;
  alternatives: {
    startTime: Date;
    endTime: Date;
    staffId: string;
    staffName: string;
  }[];
}

export interface RecurringPreviewResult {
  totalDates: number;
  availableDates: Date[];
  conflicts: ConflictPreview[];
}

/**
 * Preview recurring appointments and check for conflicts before creation
 */
export async function previewRecurringConflicts(
  data: RecurringAppointmentFormData
): Promise<ActionResult<RecurringPreviewResult>> {
  const authResult = await checkAuth("appointments:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = recurringAppointmentSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const validData = validationResult.data;

  try {
    // Verify service exists and get duration (org-scoped)
    const orgSalonIds = await getOrganizationSalonIds(authResult.salonId);
    const service = await prisma.service.findFirst({
      where: { id: validData.serviceId, salonId: { in: orgSalonIds } },
      select: { duration: true, isActive: true },
    });

    if (!service?.isActive) {
      return { success: false, error: "Service not found or inactive" };
    }

    // Get staff info for alternatives
    const staffMember = await prisma.user.findUnique({
      where: { id: validData.staffId },
      select: { firstName: true, lastName: true },
    });

    if (!staffMember) {
      return { success: false, error: "Staff member not found" };
    }

    // Get business hours
    const settings = await prisma.settings.findFirst({
      where: { salonId: authResult.salonId },
    });
    const businessStart = settings?.businessHoursStart || "09:00";
    const businessEnd = settings?.businessHoursEnd || "19:00";

    // Calculate dates based on pattern (use user-provided startDate or default to now)
    const dateConfig: RecurringDateConfig = {
      pattern: validData.pattern,
      startDate: validData.startDate ?? new Date(),
      timeOfDay: validData.timeOfDay,
      dayOfWeek: validData.dayOfWeek ?? 0,
      customWeeks: validData.customWeeks,
      specificDays: validData.specificDays,
      nthWeek: validData.nthWeek,
      endType: validData.endType,
      endAfterCount: validData.endAfterCount,
      endByDate: validData.endByDate,
      exceptionDates: [],
      timeZone: settings?.timezone || "UTC",
    };

    const dates = calculateRecurringDates(dateConfig);
    const serviceDuration = service.duration + (validData.bufferMinutes ?? 0);

    const availableDates: Date[] = [];
    const conflicts: ConflictPreview[] = [];
    const works = worksCheckFor(authResult.salonId, validData.bufferMinutes ?? 0);

    for (const date of dates) {
      const startTime = date;
      const endTime = new Date(startTime);
      endTime.setMinutes(endTime.getMinutes() + serviceDuration);

      // Check for conflicts
      const hasConflict = await checkConflict(validData.staffId, startTime, endTime, undefined, authResult.salonId, works);

      if (hasConflict) {
        // Find alternative slots for this date
        const alternatives = await findAlternativeSlotsForDate(
          validData.staffId,
          staffMember,
          date,
          serviceDuration, validData.bufferMinutes ?? 0,
          validData.timeOfDay,
          businessStart,
          businessEnd,
          authResult.salonId,
          settings?.timezone || "UTC",
          works
        );

        conflicts.push({
          date,
          reason: hasConflict === "off-hours" ? (await works.why(validData.staffId, startTime.getTime(), endTime.getTime())) ?? OFF_HOURS_REASON : "Time slot already booked",
          alternatives,
        });
      } else {
        availableDates.push(date);
      }
    }

    return {
      success: true,
      data: {
        totalDates: dates.length,
        availableDates,
        conflicts,
      },
    };
  } catch (error) {
    console.error("Error previewing conflicts:", error);
    return { success: false, error: "Failed to preview conflicts" };
  }
}

/**
 * Helper to find alternative slots for a specific date
 */
async function findAlternativeSlotsForDate(
  staffId: string,
  staffMember: { firstName: string; lastName: string },
  date: Date,
  serviceDuration: number, bufferMinutes: number, // the buffer may run past closing, like past the end of a shift
  preferredTime: string,
  businessStart: string,
  businessEnd: string,
  salonId: string,
  tz: string,
  works: WorksCheck
): Promise<ConflictPreview["alternatives"]> {
  const [startHour, startMin = 0] = businessStart.split(":").map(Number);
  const [endHour, endMin = 0] = businessEnd.split(":").map(Number);
  const businessStartMinutes = startHour * 60 + startMin;
  const businessEndMinutes = endHour * 60 + endMin;
  const [preferredHour, preferredMin] = preferredTime.split(":").map(Number);

  // Get existing appointments for the day (salon-tz day window)
  const dayStart = salonDayStart(date, tz);
  const dayEnd = salonNextDayStart(date, tz);

  const existingAppointments = await prisma.appointment.findMany({
    where: {
      salon: sameOrganizationAs(salonId), // busy at any branch is busy
      services: { some: { staffId } },
      ...overlapsDay(dayStart, dayEnd), // one from the night before that runs into the day counts too
      status: { notIn: ["CANCELLED", "NO_SHOW"] },
    }, orderBy: { startTime: "asc" }, select: { startTime: true, services: { orderBy: { order: "asc" }, select: { staffId: true, duration: true, segmentEnd: true } } } });

  const alternatives: ConflictPreview["alternatives"] = [];

  // Check slots around the preferred time (±2 hours)
  const checkTimes = [
    preferredHour * 60 + preferredMin + 30,
    preferredHour * 60 + preferredMin - 30,
    preferredHour * 60 + preferredMin + 60,
    preferredHour * 60 + preferredMin - 60,
    preferredHour * 60 + preferredMin + 90,
    preferredHour * 60 + preferredMin - 90,
    preferredHour * 60 + preferredMin + 120,
    preferredHour * 60 + preferredMin - 120,
  ].filter((t) => t >= businessStartMinutes && t + serviceDuration - bufferMinutes <= businessEndMinutes && t > 0);

  for (const timeInMinutes of checkTimes) {
    if (alternatives.length >= 4) break;

    const hour = Math.floor(timeInMinutes / 60);
    const minute = timeInMinutes % 60;

    const slotStart = salonTimeOnDay(date, hour, minute, tz);
    const slotEnd = new Date(slotStart.getTime() + serviceDuration * 60 * 1000);

    // Check for conflicts
    // ...and only while they're working (weekly hours)
    const hasConflict = busyIn(existingAppointments, staffId, slotStart, slotEnd);
    if (!hasConflict && (await works(staffId, slotStart.getTime(), slotEnd.getTime())) && !alternatives.some((a) => a.startTime.getTime() === slotStart.getTime())) {
      alternatives.push({
        startTime: slotStart,
        endTime: slotEnd,
        staffId,
        staffName: `${staffMember.firstName} ${staffMember.lastName}`,
      });
    }
  }

  return alternatives;
}

/**
 * Get alternative time slots when there's a conflict
 */
export async function getAlternativeSlots(params: {
  staffId: string;
  date: Date;
  serviceId: string;
  preferredTime: string;
}): Promise<ActionResult<{ startTime: Date; endTime: Date }[]>> {
  const authResult = await checkAuth("appointments:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const { staffId, date, serviceId, preferredTime } = params;
  const works = worksCheckFor(authResult.salonId);

  try {
    // Org-scoped service lookup
    const orgSalonIds = await getOrganizationSalonIds(authResult.salonId);
    const service = await prisma.service.findFirst({
      where: { id: serviceId, salonId: { in: orgSalonIds } },
      select: { duration: true },
    });

    if (!service) {
      return { success: false, error: "Service not found" };
    }

    // Get business hours from settings
    const settings = await prisma.settings.findFirst({
      where: { salonId: authResult.salonId },
    });
    const businessStart = settings?.businessHoursStart || "09:00";
    const businessEnd = settings?.businessHoursEnd || "19:00";

    const [startHour, startMin = 0] = businessStart.split(":").map(Number);
    const [endHour, endMin = 0] = businessEnd.split(":").map(Number);
    const businessStartMinutes = startHour * 60 + startMin;
    const businessEndMinutes = endHour * 60 + endMin;
    const [preferredHour, preferredMin] = preferredTime.split(":").map(Number);
    const tz = settings?.timezone || "UTC";

    // Get existing appointments for the day (salon-tz day window)
    const dayStart = salonDayStart(date, tz);
    const dayEnd = salonNextDayStart(date, tz);

    const existingAppointments = await prisma.appointment.findMany({
      where: {
        salon: sameOrganizationAs(authResult.salonId), // busy at any branch is busy
        services: { some: { staffId } },
        ...overlapsDay(dayStart, dayEnd), // one from the night before that runs into the day counts too
        status: { notIn: ["CANCELLED", "NO_SHOW"] },
      }, orderBy: { startTime: "asc" }, select: { startTime: true, services: { orderBy: { order: "asc" }, select: { staffId: true, duration: true, segmentEnd: true } } } });

    // Find available slots
    const slots: { startTime: Date; endTime: Date }[] = [];
    const slotDuration = service.duration;

    // Check slots around the preferred time first (±2 hours)
    const checkTimes = [
      preferredHour * 60 + preferredMin,
      preferredHour * 60 + preferredMin + 30,
      preferredHour * 60 + preferredMin - 30,
      preferredHour * 60 + preferredMin + 60,
      preferredHour * 60 + preferredMin - 60,
      preferredHour * 60 + preferredMin + 90,
      preferredHour * 60 + preferredMin - 90,
      preferredHour * 60 + preferredMin + 120,
      preferredHour * 60 + preferredMin - 120,
    ].filter((t) => t >= businessStartMinutes && t + slotDuration <= businessEndMinutes);

    for (const timeInMinutes of checkTimes) {
      if (slots.length >= 5) break;

      const hour = Math.floor(timeInMinutes / 60);
      const minute = timeInMinutes % 60;

      const slotStart = salonTimeOnDay(date, hour, minute, tz);
      const slotEnd = new Date(slotStart.getTime() + slotDuration * 60 * 1000);

      // Check for conflicts
      // ...and only while they're working (weekly hours)
      const hasConflict = busyIn(existingAppointments, staffId, slotStart, slotEnd);
      if (!hasConflict && (await works(staffId, slotStart.getTime(), slotEnd.getTime())) && !slots.some((s) => s.startTime.getTime() === slotStart.getTime())) {
        slots.push({ startTime: slotStart, endTime: slotEnd });
      }
    }

    return { success: true, data: slots };
  } catch (error) {
    console.error("Error getting alternative slots:", error);
    return { success: false, error: "Failed to get alternative slots" };
  }
}


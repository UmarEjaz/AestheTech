"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { worksCheckFor, type WorksCheck } from "@/lib/staff-hours";
import { verifyStaffProviders } from "@/lib/staff-providers";
import { pastStaffAfter } from "@/lib/bookable-staff";
import { sameOrganizationAs } from "@/lib/org-scope";
import { isOverlapConstraintError } from "@/lib/appointment-segments";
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
async function checkConflict(staffId: string, startTime: Date, endTime: Date, excludeId: string | undefined, salonId: string, works: WorksCheck): Promise<false | "off-hours" | "booked"> {
  if (!(await works(staffId, startTime.getTime(), endTime.getTime()))) return "off-hours";
  const conflict = await prisma.appointment.findFirst({
    where: {
      services: { some: { staffId } },
      salon: sameOrganizationAs(salonId), // busy at any branch of the organization is busy
      id: excludeId ? { not: excludeId } : undefined,
      status: { notIn: ["CANCELLED", "NO_SHOW"] },
      startTime: { lt: endTime },
      endTime: { gt: startTime },
    },
  });
  return conflict ? "booked" : false;
}
const OFF_HOURS_REASON = "Staff member isn't working then";
// Saves one occurrence; false (that date is skipped, like any clash) when the database refuses a double-booking made since the check
const saved = async (write: Promise<unknown>): Promise<boolean> => Promise.resolve(write).then(() => true, (e: unknown) => (isOverlapConstraintError(e) ? false : Promise.reject(e)));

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
    return { success: false, error: "Unauthorized" };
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
    const works = worksCheckFor(authResult.salonId);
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
        const altEndTime = new Date(alternative.endTime);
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

        if (!(await saved(prisma.appointment.create({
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
        })))) { skippedDates.push({ date: formatInTz(date, "MMM d, yyyy", tz), reason: "Time slot conflict" }); continue; }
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

      if (!(await saved(prisma.appointment.create({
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
      })))) { skippedDates.push({ date: formatInTz(date, "MMM d, yyyy", tz), reason: "Time slot conflict" }); continue; }
      createdCount++;
    }

    // Update occurrences created count
    await prisma.recurringAppointmentSeries.update({
      where: { id: series.id },
      data: { occurrencesCreated: createdCount },
    });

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

    return {
      success: true,
      data: {
        series: updatedSeries!,
        createdCount,
        skippedDates,
      },
    };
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
    return { success: false, error: "Unauthorized" };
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
    return { success: false, error: "Unauthorized" };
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
  data: UpdateRecurringSeriesFormData
): Promise<ActionResult<RecurringSeriesListItem>> {
  const authResult = await checkAuth("appointments:update");
  if (!authResult) {
    return { success: false, error: "Unauthorized" };
  }

  const validationResult = updateRecurringSeriesSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  try {
    const series = await prisma.recurringAppointmentSeries.findFirst({
      where: { id: seriesId, salonId: authResult.salonId },
    });

    if (!series) {
      return { success: false, error: "Recurring series not found" };
    }

    if (!series.isActive) {
      return { success: false, error: "Cannot update cancelled series" };
    }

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

    const updatedSeries = await prisma.recurringAppointmentSeries.update({
      where: { id: seriesId },
      data: updateData,
      include: recurringSeriesInclude,
    });

    if (Object.keys(changes).length > 0) {
      await logAuditAction(seriesId, "UPDATED", authResult.userId, changes);
    }

    revalidatePath("/dashboard/appointments");
    revalidatePath("/dashboard/clients");

    return { success: true, data: updatedSeries };
  } catch (error) {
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
    return { success: false, error: "Unauthorized" };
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
          include: { services: { select: { staffId: true } } }, // who does each now (one may have been changed alone)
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

    // Update the series record first
    await updateRecurringSeries(seriesId, data);

    // Update future appointments (use new bufferMinutes if provided, otherwise use existing)
    let updatedCount = 0;
    const skippedDueToConflict: string[] = [];
    const works = worksCheckFor(authResult.salonId);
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
      if (staffOrTimeChanging) {
        const hasConflict = await checkConflict(targetStaffId, targetStart, targetEnd, appointment.id, authResult.salonId, works);

        if (hasConflict) {
          // Skip the whole staff+time change for this occurrence (notes may still apply below).
          skippedDueToConflict.push(formatInTz(appointment.startTime, "MMM d, yyyy", tz));
        } else {
          // The (single) service line: a new provider, and/or its busy window moved with the time, which the
          // database's double-booking rule reads
          const line = { ...(staffChanging && { staffId: targetStaffId }), ...(timeOfDay && { segmentStart: targetStart, segmentEnd: targetEnd }) };
          if (Object.keys(line).length > 0) appointmentUpdateData.services = { updateMany: { where: {}, data: line } };
          // Remembering who had it, so it can be given back
          if (staffChanging) appointmentUpdateData.pastStaffIds = pastStaffAfter(appointment.pastStaffIds, before, [targetStaffId]) ?? undefined;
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
        if (!(await saved(prisma.appointment.update({
          where: { id: appointment.id },
          data: appointmentUpdateData,
        })))) { skippedDueToConflict.push(formatInTz(appointment.startTime, "MMM d, yyyy", tz)); continue; }
        updatedCount++;
      }
    }

    await logAuditAction(seriesId, "APPOINTMENTS_UPDATED", authResult.userId, {
      updatedCount,
      changes: { staffId, timeOfDay, notes },
    });

    revalidatePath("/dashboard/appointments");
    revalidatePath("/dashboard/clients");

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
    return { success: false, error: "Unauthorized" };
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
    return { success: false, error: "Unauthorized" };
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
    return { success: false, error: "Unauthorized" };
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
    return { success: false, error: "Unauthorized" };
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
    let createdCount = 0;
    const works = worksCheckFor(authResult.salonId);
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

      if (!(await saved(prisma.appointment.create({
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
      })))) { skippedDates.push(formatInTz(date, "MMM d, yyyy", tz)); continue; }
      createdCount++;
    }

    // Update occurrences count
    await prisma.recurringAppointmentSeries.update({
      where: { id: seriesId },
      data: { occurrencesCreated: series.occurrencesCreated + createdCount },
    });

    await logAuditAction(seriesId, "EXTENDED", authResult.userId, {
      additionalMonths,
      appointmentsCreated: createdCount,
      skippedCount: skippedDates.length,
    });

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
    return { success: false, error: "Unauthorized" };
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
    return { success: false, error: "Unauthorized" };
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
    return { success: false, error: "Unauthorized" };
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
    return { success: false, error: "Unauthorized" };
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
    return { success: false, error: "Unauthorized" };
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
    return { success: false, error: "Unauthorized" };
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
    return { success: false, error: "Unauthorized" };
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
    const works = worksCheckFor(authResult.salonId);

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
          serviceDuration,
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
  serviceDuration: number,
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
      startTime: { gte: dayStart, lt: dayEnd },
      status: { notIn: ["CANCELLED", "NO_SHOW"] },
    },
    orderBy: { startTime: "asc" },
    select: { startTime: true, endTime: true },
  });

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
  ].filter((t) => t >= businessStartMinutes && t + serviceDuration <= businessEndMinutes && t > 0);

  for (const timeInMinutes of checkTimes) {
    if (alternatives.length >= 4) break;

    const hour = Math.floor(timeInMinutes / 60);
    const minute = timeInMinutes % 60;

    const slotStart = salonTimeOnDay(date, hour, minute, tz);
    const slotEnd = new Date(slotStart.getTime() + serviceDuration * 60 * 1000);

    // Check for conflicts
    // ...and only while they're working (weekly hours)
    const hasConflict = existingAppointments.some((apt) => slotStart < apt.endTime && slotEnd > apt.startTime);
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
    return { success: false, error: "Unauthorized" };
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
        startTime: { gte: dayStart, lt: dayEnd },
        status: { notIn: ["CANCELLED", "NO_SHOW"] },
      },
      orderBy: { startTime: "asc" },
      select: { startTime: true, endTime: true },
    });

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
      const hasConflict = existingAppointments.some((apt) => slotStart < apt.endTime && slotEnd > apt.startTime);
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


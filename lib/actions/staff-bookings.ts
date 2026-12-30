"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { isRealDay } from "@/lib/utils/real-day";
import { checkAuth } from "@/lib/auth-helpers";
import { hasPermission } from "@/lib/permissions";
import { seesAppointmentsAt } from "@/lib/appointment-visibility";
import { branchAuthorities, loadOrg } from "@/lib/branch-authority";
import { activeMemberAt, bookableStaffAt, pastStaffAfter } from "@/lib/bookable-staff";
import { runSerializable } from "@/lib/db-retry";
import { holdStaffAtBranch, StaffAway, StaffGone } from "@/lib/staff-providers";
import { invalidateDashboardCache } from "@/lib/redis";
import { upcomingBookingsWhere } from "@/lib/upcoming-bookings";
import { busySegments, computeSegments, hasSegmentConflict, isOverlapConstraintError, type Segment } from "@/lib/appointment-segments";
import { loadStaffHours, staffHoursRefusal, worksDuring } from "@/lib/staff-hours";
import type { ActionResult } from "@/lib/types";
import type { Prisma } from "@prisma/client";
import { dayStartInTz } from "@/lib/utils/timezone";
import { logAudit } from "./audit";

/** One booking in the list. Times are ISO strings; the browser shows them in the salon's timezone. */
export interface UpcomingBooking {
  id: string;
  startTime: string;
  clientName: string;
  /** The services on it that this person does. */
  services: string[];
  /** Those services' lines, as listed: a reassignment moves exactly these, or nothing if they've changed since. */
  lineIds: string[];
  /** Of the people it could go to, those already busy during this person's part of it. */
  busyIds: string[];
  /** Of the people it could go to, those not working then (their weekly hours). */
  offIds: string[];
}

export interface UpcomingBookingsPage {
  /** All of this person's upcoming bookings there, not just this page. */
  total: number;
  items: UpcomingBooking[];
  /** Are there more after the last one here? */
  hasMore: boolean;
  /** How many of them come before this page (still theirs), to show "11–20 of 34". */
  before: number;
  /** Who the bookings can be reassigned to, or null when they can't be reassigned from here. */
  reassignTo: { id: string; name: string }[] | null;
  /** That branch's timezone, to show the times in (a branch can be in another timezone). */
  timezone: string;
  /** Only how many: you may not see appointments there. */
  countOnly?: true;
}

const PAGE_SIZE = 10;
// Bookings that no longer hold anyone's time
const FREED_STATUSES = ["CANCELLED", "NO_SHOW"] as const;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Salon-calendar days, "yyyy-MM-dd", first and last included. */
export interface DayRange {
  from: string;
  to: string;
}
/** Where a page starts: just after this booking (null for the first page). */
export interface BookingsCursor {
  startTime: string;
  id: string;
}
// A real calendar day ("2026-02-31" isn't one)
const day = z.string().regex(DAY).refine(isRealDay);
const inputSchema = z.object({
  userId: z.string().min(1),
  salonId: z.string().min(1),
  after: z.object({ startTime: z.string().datetime(), id: z.string().min(1) }).nullable(),
  within: z.object({ from: day, to: day }).refine((r) => r.from <= r.to).nullish(),
});

type Line = { id: string; staffId: string; duration: number; active: boolean; segmentEnd?: Date | null };
/** Whether a booking line is as it was read: who does it, how long it takes, and when its busy time ends. */
function sameLine(now: Line, was: Line): boolean {
  return now.id === was.id && now.staffId === was.staffId && now.duration === was.duration && now.active === was.active && (now.segmentEnd?.getTime() ?? null) === (was.segmentEnd?.getTime() ?? null);
}

/**
 * The time slices of a booking that `userId` still does (its live services): their busy time, buffer included, or
 * with `serviceOnly` just the service (what must fit someone's hours: a buffer may run past the end of a shift).
 */
function slicesOf(start: Date, lines: Omit<Line, "id">[], userId: string, serviceOnly = false): Segment[] {
  return (serviceOnly ? computeSegments : busySegments)(start.getTime(), lines).filter((s, i) => s.staffId === userId && lines[i].active);
}

/**
 * Of `candidates`, who is already booked during each booking's slices, at any branch of the organization (a
 * person busy at another branch is busy)? One query for the whole page: only bookings overlapping one of the
 * page's slices are read, however busy the salon is.
 */
async function busyByBooking(salonIds: string[], candidates: string[], slices: Map<string, Segment[]>): Promise<Map<string, string[]>> {
  const all = [...slices.values()].flat();
  const busy = new Map<string, string[]>();
  if (candidates.length === 0 || all.length === 0) return busy;
  const others = await prisma.appointment.findMany({
    where: {
      salonId: { in: salonIds },
      status: { notIn: [...FREED_STATUSES] },
      services: { some: { staffId: { in: candidates } } },
      OR: all.map((s) => ({ startTime: { lt: new Date(s.endMs) }, endTime: { gt: new Date(s.startMs) } })),
    },
    select: { id: true, startTime: true, services: { orderBy: { order: "asc" }, select: { staffId: true, duration: true, segmentEnd: true } } },
  });
  // Each booking is compared with every other one, the rest of this page included (two of them can overlap); only itself is left out
  const otherSegs = others.flatMap((o) => busySegments(o.startTime.getTime(), o.services).map((seg) => ({ ...seg, bookingId: o.id })));
  for (const [id, mine] of slices) {
    const ids = new Set<string>();
    for (const b of otherSegs) if (b.bookingId !== id && candidates.includes(b.staffId) && mine.some((a) => a.startMs < b.endMs && a.endMs > b.startMs)) ids.add(b.staffId);
    busy.set(id, [...ids]);
  }
  return busy;
}

/**
 * A page of a person's upcoming bookings at a branch of your organization, soonest first, starting just after
 * `after`. Pages continue from the last booking shown rather than counting rows, so bookings reassigned
 * meanwhile can't make a page skip any, and it stays quick however many there are. For a branch you don't work
 * at, or where you may not see appointments (unless you're the org owner), only the count is given. At the branch you're using,
 * and if you may change appointments, it also says who each could go to instead, and who is busy or off then.
 */
export async function getUpcomingBookings(input: { userId: string; salonId: string; after: BookingsCursor | null; within?: DayRange | null }): Promise<ActionResult<UpcomingBookingsPage>> {
  const authResult = await checkAuth("staff:view");
  if (!authResult) return { success: false, error: "You don't have permission to do this." };
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: "Invalid request" };
  const { userId, salonId } = parsed.data;

  try {
    const org = await loadOrg(authResult.salonId);
    if (!org || !org.branches.some((b) => b.id === salonId)) return { success: false, error: "Branch is not in your organization" };

    // Only those touching these days, when asked (e.g. the days of some time off)
    const within = parsed.data.within;
    const tz = (await prisma.settings.findFirst({ where: { salonId }, select: { timezone: true } }))?.timezone || "UTC";
    const where: Prisma.AppointmentWhereInput = within
      ? { AND: [upcomingBookingsWhere(userId, salonId, new Date()), { startTime: { lt: dayStartInTz(within.to, tz, 1) }, endTime: { gt: dayStartInTz(within.from, tz) } }] }
      : upcomingBookingsWhere(userId, salonId, new Date());
    // A branch's bookings (clients, times) are shown only to someone who may see appointments there (or the org owner);
    // anyone else is told only how many there are, so the box can still say to switch there, or who to ask
    const there = salonId === authResult.salonId ? null : (await branchAuthorities(authResult, org.rootId, [salonId])).get(salonId);
    const seesDetails = there
      ? there.superAdmin || ((there.orgOwner || there.roleId !== null) && (await seesAppointmentsAt(salonId, there.orgOwner ? null : there.roleId, false, authResult.userId, there.orgOwner)))
      : await seesAppointmentsAt(authResult.salonId, authResult.roleId, authResult.isSuperAdmin, authResult.userId);
    if (!seesDetails) {
      return { success: true, data: { total: await prisma.appointment.count({ where }), items: [], hasMore: false, before: 0, reassignTo: null, timezone: tz, countOnly: true } };
    }
    const canReassign =
      salonId === authResult.salonId &&
      (await hasPermission(authResult.roleId, "appointments:update", authResult.isSuperAdmin, authResult.salonId, authResult.userId));
    const [total, people] = await Promise.all([
      prisma.appointment.count({ where }),
      canReassign
        ? prisma.userSalon.findMany({
            where: { ...bookableStaffAt(salonId), userId: { not: userId } },
            select: { user: { select: { id: true, firstName: true, lastName: true } } },
            orderBy: { user: { firstName: "asc" } },
          })
        : Promise.resolve(null),
    ]);
    const after = parsed.data.after;
    const pastCursor = after ? { OR: [{ startTime: { gt: new Date(after.startTime) } }, { startTime: new Date(after.startTime), id: { gt: after.id } }] } : null;
    // Counted fresh: earlier ones reassigned since are no longer theirs, so a fixed "page × 10" would be wrong
    const before = after && total > 0 ? await prisma.appointment.count({ where: { AND: [where, { NOT: pastCursor! }] } }) : 0;
    const page = total === 0 ? [] : await prisma.appointment.findMany({
      where: pastCursor ? { AND: [where, pastCursor] } : where,
      orderBy: [{ startTime: "asc" }, { id: "asc" }],
      take: PAGE_SIZE + 1, // one extra, to know whether there are more
      select: {
        id: true,
        startTime: true,
        client: { select: { firstName: true, lastName: true } },
        services: { orderBy: { order: "asc" }, select: { id: true, staffId: true, duration: true, active: true, segmentEnd: true, service: { select: { name: true } } } },
      },
    });
    const rows = page.slice(0, PAGE_SIZE);
    const reassignTo = people?.map((p) => ({ id: p.user.id, name: `${p.user.firstName} ${p.user.lastName}` })) ?? null;
    const slices = new Map(rows.map((r) => [r.id, slicesOf(r.startTime, r.services, userId)]));
    const served = new Map(rows.map((r) => [r.id, slicesOf(r.startTime, r.services, userId, true)]));
    const ids = reassignTo?.map((p) => p.id) ?? [];
    const [busy, hours] = reassignTo
      ? await Promise.all([busyByBooking(org.branches.map((b) => b.id), ids, slices), loadStaffHours(salonId, ids)])
      : [new Map<string, string[]>(), null];
    // Who isn't working during this person's part of the booking
    const offFor = (id: string): string[] =>
      hours ? ids.filter((to) => !(served.get(id) ?? []).every((s) => worksDuring(hours, { ...s, staffId: to }, tz))) : [];
    return {
      success: true,
      data: {
        total,
        hasMore: page.length > PAGE_SIZE,
        before,
        reassignTo,
        timezone: tz,
        items: rows.map((r) => ({
          id: r.id,
          startTime: r.startTime.toISOString(),
          clientName: `${r.client.firstName} ${r.client.lastName}`,
          services: r.services.filter((s) => s.staffId === userId && s.active).map((s) => s.service.name),
          lineIds: r.services.filter((s) => s.staffId === userId && s.active).map((s) => s.id),
          busyIds: busy.get(r.id) ?? [],
          offIds: offFor(r.id),
        })),
      },
    };
  } catch (error) {
    console.error("Error fetching upcoming bookings:", error);
    return { success: false, error: "Failed to load their bookings" };
  }
}

// seenStart: when the booking was as the list showed it (moved since, e.g. out of the days off being covered: not moved)
// seenLines: the services' lines the list showed (another service set since, e.g. after an edit at the same time: not moved)
const reassignSchema = z.object({ appointmentId: z.string().min(1), fromStaffId: z.string().min(1), toStaffId: z.string().min(1), seenStart: z.string().datetime(), seenLines: z.array(z.string().min(1)).max(50) });

/**
 * Give one person's part of an upcoming booking at the branch you're using to someone else who takes bookings
 * there (or had this booking before) and is free then. Checked and written together, so two reassignments
 * can't double-book anyone. The person it's taken from is remembered, so it can be given back to them.
 */
export async function reassignBooking(input: { appointmentId: string; fromStaffId: string; toStaffId: string; seenStart: string; seenLines: string[] }): Promise<ActionResult<{ toName: string }>> {
  const authResult = await checkAuth("appointments:update");
  if (!authResult) return { success: false, error: "You don't have permission to do this." };
  const parsed = reassignSchema.safeParse(input);
  if (!parsed.success || parsed.data.fromStaffId === parsed.data.toStaffId) return { success: false, error: "Invalid request" };
  const { appointmentId, fromStaffId, toStaffId, seenStart, seenLines } = parsed.data;
  const salonId = authResult.salonId;

  try {
    const [appt, to] = await Promise.all([
      prisma.appointment.findFirst({
        where: { id: appointmentId, ...upcomingBookingsWhere(fromStaffId, salonId, new Date()) },
        select: { startTime: true, pastStaffIds: true, services: { orderBy: { order: "asc" }, select: { id: true, staffId: true, duration: true, active: true, segmentEnd: true } } },
      }),
      prisma.userSalon.findFirst({ where: { userId: toStaffId, ...activeMemberAt(salonId) }, select: { isServiceProvider: true, user: { select: { firstName: true, lastName: true } } } }),
    ]);
    if (!appt || appt.startTime.getTime() !== new Date(seenStart).getTime()) return { success: false, error: "This booking was changed by someone else, so the list is being reloaded. Try again once it shows." };
    // Anyone who takes bookings here, or someone it's going back to
    if (!to || (!to.isServiceProvider && !appt.pastStaffIds.includes(toStaffId))) return { success: false, error: "That staff member can't take bookings." };
    const toName = `${to.user.firstName} ${to.user.lastName}`;

    // Only the person's live services move (a removed one keeps who it was)
    const movesLine = (s: { staffId: string; active: boolean }): boolean => s.staffId === fromStaffId && s.active;
    const lines = appt.services.map((s) => ({ staffId: movesLine(s) ? toStaffId : s.staffId, duration: s.duration, segmentEnd: s.segmentEnd }));
    const moved = appt.services.filter(movesLine).map((s) => s.id);
    if ([...moved].sort().join() !== [...seenLines].sort().join()) return { success: false, error: "This booking was changed by someone else, so the list is being reloaded. Try again once it shows." };
    // Only the slices they'd take over are checked: the service itself against their hours (a buffer may run past the
    // end of their shift), and below the whole busy time, buffer included, against their other bookings
    const theirs = computeSegments(appt.startTime.getTime(), lines).filter((_, i) => movesLine(appt.services[i]));
    const theirsBusy = busySegments(appt.startTime.getTime(), lines).filter((_, i) => movesLine(appt.services[i]));
    const offHours = await staffHoursRefusal(salonId, theirs);
    if (offHours) return { success: false, error: offHours };
    const outcome = await runSerializable(async (tx): Promise<"moved" | "busy" | "changed" | "cant"> => {
      // Someone may have edited, reassigned, cancelled or finished it since we read it: then nothing is moved
      // ...its lengths and buffer included: the slices checked here were worked out from them
      const now = await tx.appointment.findFirst({ where: { id: appointmentId, ...upcomingBookingsWhere(fromStaffId, salonId, new Date()) }, select: { startTime: true, pastStaffIds: true, services: { orderBy: { order: "asc" }, select: { id: true, staffId: true, duration: true, active: true, segmentEnd: true } } } });
      const same = now && now.startTime.getTime() === appt.startTime.getTime() && now.services.length === appt.services.length && now.services.every((s, i) => sameLine(s, appt.services[i]));
      if (!same) return "changed";
      await holdStaffAtBranch(tx, [toStaffId], salonId, theirs); // still works here (and isn't off then), and stays so until it's saved
      // ...and still takes bookings here (or it's going back to them): "Takes bookings" switched off meanwhile stops it
      const toNow = await tx.userSalon.findFirst({ where: { userId: toStaffId, ...activeMemberAt(salonId) }, select: { isServiceProvider: true } });
      if (!toNow || (!toNow.isServiceProvider && !now.pastStaffIds.includes(toStaffId))) return "cant";
      // At any branch of the organization: someone booked at another branch is busy too
      if (await hasSegmentConflict(tx, salonId, theirsBusy, appointmentId)) return "busy";
      await tx.appointmentService.updateMany({ where: { id: { in: moved }, staffId: fromStaffId }, data: { staffId: toStaffId } });
      const past = pastStaffAfter(now.pastStaffIds, [fromStaffId], [toStaffId]);
      if (past) await tx.appointment.update({ where: { id: appointmentId }, data: { pastStaffIds: past } });
      return "moved";
    });
    if (outcome === "changed") return { success: false, error: "This booking was changed by someone else, so the list is being reloaded. Try again once it shows." };
    if (outcome === "cant") return { success: false, error: `${toName} no longer takes bookings here, so the list is being reloaded. Pick someone else once it shows.` };
    if (outcome === "busy") return { success: false, error: `${toName} is already booked at that time.` };

    await logAudit({
      action: "APPOINTMENT_REASSIGNED",
      entityType: "Appointment",
      entityId: appointmentId,
      salonId,
      userId: authResult.userId,
      userRole: authResult.role,
      details: { fromStaffId, toStaffId, services: moved.length },
    });
    revalidatePath("/dashboard/appointments");
    revalidatePath(`/dashboard/staff/${fromStaffId}`);
    await invalidateDashboardCache(salonId);
    return { success: true, data: { toName } };
  } catch (error) {
    if (isOverlapConstraintError(error)) return { success: false, error: "That staff member is already booked at that time." };
    if (error instanceof StaffGone) return { success: false, error: "The person you picked no longer works at this branch, so the list is being reloaded. Pick someone else once it shows." };
    if (error instanceof StaffAway) return { success: false, error: error.message }; // time off saved meanwhile
    console.error("Error reassigning booking:", error);
    return { success: false, error: "Failed to reassign the booking" };
  }
}

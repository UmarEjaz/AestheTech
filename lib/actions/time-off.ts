"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { isRealDay } from "@/lib/utils/real-day";
import { checkAuth } from "@/lib/auth-helpers";
import { hasPermission } from "@/lib/permissions";
import { loadOrg, lockStaffPlaces, placesOf, PLACES_CHANGED } from "@/lib/branch-authority";
import { activeMemberAt } from "@/lib/bookable-staff";
import { lockStaffSchedule } from "@/lib/schedule-conflicts";
import { isModuleEnabled } from "@/lib/actions/modules";
import { formatDateOnly, formatInTz } from "@/lib/utils/timezone";
import type { ActionResult } from "@/lib/types";
import { everyBranchRefusal } from "@/lib/staff-identity";
import { sameOrganizationAs } from "@/lib/org-scope";
import { logAudit } from "./audit";
import type { Prisma } from "@prisma/client";
import type { AuthResult } from "@/lib/auth-helpers";

const YOUR_PLACES_CHANGED = "Your role or branch access changed while this was saving, so nothing was saved. Refresh the page and try again.";

/**
 * Inside the save: holds where the person works, and where you do (your roles are what allowed it), until it's saved,
 * and says whose changed since they were judged. Locks in a fixed order, as creating a branch does.
 */
async function stillAsJudged(tx: Prisma.TransactionClient, auth: AuthResult, staffId: string, theirs: string, mine: string): Promise<string | null> {
  for (const u of auth.isSuperAdmin ? [staffId] : [...new Set([staffId, auth.userId])].sort()) await lockStaffPlaces(tx, u);
  if ((await placesOf(tx, staffId)) !== theirs) return PLACES_CHANGED;
  return !auth.isSuperAdmin && (await placesOf(tx, auth.userId)) !== mine ? YOUR_PLACES_CHANGED : null;
}

/** Some days off, as the profile shows them. Days are "yyyy-MM-dd" in the salon's calendar, both included. */
export interface TimeOffItem {
  id: string;
  from: string;
  to: string;
  reason: string | null;
  addedBy: string | null; // who added it (null if they've since been deleted)
  addedAt: string; // when, as an ISO time
}

const MAX_DAYS = 366;
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a date")
  .refine(isRealDay, "Pick a real date"); // not "2026-02-31", nor "2027-13-01" (which isn't a date at all)
const addSchema = z
  .object({ staffId: z.string().min(1), from: day, to: day, reason: z.string().trim().max(200, "Keep the reason under 200 characters").optional() })
  .refine((v) => v.to >= v.from, { message: "The last day off can't be before the first." });

const asDate = (d: string): Date => new Date(`${d}T00:00:00Z`); // a @db.Date
const asDay = (d: Date): string => d.toISOString().slice(0, 10);
const fullName = (u: { firstName: string; lastName: string } | null): string | null => (u ? `${u.firstName} ${u.lastName}`.trim() : null);
const label = (from: string, to: string): string =>
  from === to ? formatDateOnly(asDate(from), "EEE d MMM yyyy") : `${formatDateOnly(asDate(from), "EEE d MMM")} – ${formatDateOnly(asDate(to), "EEE d MMM yyyy")}`;

/** One page of someone's time off, and whether more comes after it. */
export interface TimeOffPage {
  items: TimeOffItem[];
  hasMore: boolean;
}
const PAGE = 20;

/**
 * A person's time off from today on, soonest first, a page at a time: `after` is the last one already shown.
 * Anyone who can see staff can see it.
 */
export async function getTimeOff(staffId: string, after?: { from: string; id: string }): Promise<ActionResult<TimeOffPage>> {
  const authResult = await checkAuth("staff:view");
  if (!authResult) return { success: false, error: "Unauthorized" };
  if (after !== undefined && !z.object({ from: day, id: z.string().min(1) }).safeParse(after).success) return { success: false, error: "Invalid request" };
  try {
    const org = await loadOrg(authResult.salonId);
    const ids = org?.branches.map((b) => b.id) ?? [];
    const member = await prisma.userSalon.findFirst({ where: { userId: staffId, salonId: { in: ids } }, select: { id: true } });
    if (!member) return { success: false, error: "Staff member not found" };
    const settings = await prisma.settings.findFirst({ where: { salonId: authResult.salonId }, select: { timezone: true } });
    const today = formatInTz(new Date(), "yyyy-MM-dd", settings?.timezone || "UTC");
    // Recorded at any branch of the organization, closed ones too: the same time off that blocks bookings
    const rows = await prisma.timeOff.findMany({
      where: {
        staffId, salon: sameOrganizationAs(authResult.salonId), endDate: { gte: asDate(today) },
        // After the last one shown, by its date then id (still right if that one was removed meanwhile)
        ...(after && { OR: [{ startDate: { gt: asDate(after.from) } }, { startDate: asDate(after.from), id: { gt: after.id } }] }),
      },
      orderBy: [{ startDate: "asc" }, { id: "asc" }], // the id breaks ties, so pages never skip or repeat one
      take: PAGE + 1, // one extra says whether there's more
      select: { id: true, startDate: true, endDate: true, reason: true, createdAt: true, createdBy: { select: { firstName: true, lastName: true } } },
    });
    const items = rows.slice(0, PAGE).map((r) => ({ id: r.id, from: asDay(r.startDate), to: asDay(r.endDate), reason: r.reason, addedBy: fullName(r.createdBy), addedAt: r.createdAt.toISOString() }));
    return { success: true, data: { items, hasMore: rows.length > PAGE } };
  } catch (error) {
    console.error("Error loading time off:", error);
    return { success: false, error: "Failed to load time off" };
  }
}

/**
 * Give someone working at the branch you're using some whole days off. From then on nobody can book them on
 * those days, at any branch, so you must be above them at every branch they work at. Nobody adds their own, except
 * the org owner (nobody is above them). Bookings they already have then stay theirs (the box lists them, to reassign).
 */
export async function addTimeOff(input: { staffId: string; from: string; to: string; reason?: string }): Promise<ActionResult<TimeOffItem>> {
  const authResult = await checkAuth("schedules:create");
  if (!authResult) return { success: false, error: "Unauthorized" };
  const parsed = addSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
  const { staffId, from, to } = parsed.data;
  const reason = parsed.data.reason || null;
  const salonId = authResult.salonId;

  try {
    if (!authResult.isSuperAdmin && !(await isModuleEnabled(salonId, "schedules"))) return { success: false, error: "Schedules is not enabled for this salon." };
    const settings = await prisma.settings.findFirst({ where: { salonId }, select: { timezone: true } });
    if (from < formatInTz(new Date(), "yyyy-MM-dd", settings?.timezone || "UTC")) return { success: false, error: "Time off can't start in the past." };
    if ((asDate(to).getTime() - asDate(from).getTime()) / 86_400_000 + 1 > MAX_DAYS) return { success: false, error: "Time off can be at most a year at once." };
    const member = await prisma.userSalon.findFirst({ where: { userId: staffId, ...activeMemberAt(salonId) }, select: { user: { select: { firstName: true } } } });
    if (!member) return { success: false, error: "Staff member not found or inactive" };
    // Time off counts at every branch, so you must be above them at every branch they work at (never your own,
    // unless you're the org owner). Judged on where they work now, which must still be so when it's saved.
    const [places, mine] = await Promise.all([placesOf(prisma, staffId), authResult.isSuperAdmin ? "" : placesOf(prisma, authResult.userId)]);
    const refusal = await everyBranchRefusal(authResult, { id: staffId, firstName: member.user.firstName });
    if (refusal) return { success: false, error: refusal };

    // Checked and saved together, one save per person at a time (the shift lock), so two quick saves can't overlap
    const saved = await prisma.$transaction(async (tx) => {
      const changed = await stillAsJudged(tx, authResult, staffId, places, mine); // before the shift lock, as removing them from a branch
      if (changed) return { clash: null, row: null, changed };
      await lockStaffSchedule(tx, staffId);
      const clash = await tx.timeOff.findFirst({
        where: { staffId, salon: sameOrganizationAs(salonId), startDate: { lte: asDate(to) }, endDate: { gte: asDate(from) } },
        select: { startDate: true, endDate: true },
      });
      if (clash) return { clash, row: null, changed: null };
      const row = await tx.timeOff.create({
        data: { salonId, staffId, startDate: asDate(from), endDate: asDate(to), reason, createdById: authResult.userId },
        select: { id: true, createdAt: true, createdBy: { select: { firstName: true, lastName: true } } },
      });
      return { clash: null, row, changed: null };
    });
    const { clash, row } = saved;
    if (saved.changed) return { success: false, error: saved.changed };
    if (!row) return { success: false, error: `${member.user.firstName} already has time off then (${label(asDay(clash!.startDate), asDay(clash!.endDate))}).` };
    await logAudit({
      action: "TIME_OFF_ADDED",
      entityType: "TimeOff",
      entityId: row.id,
      userId: authResult.userId,
      userRole: authResult.role,
      salonId,
      details: { staffId, from, to, reason },
    });
    revalidatePath(`/dashboard/staff/${staffId}`);
    revalidatePath("/dashboard/appointments");
    return { success: true, data: { id: row.id, from, to, reason, addedBy: fullName(row.createdBy), addedAt: row.createdAt.toISOString() } };
  } catch (error) {
    console.error("Error adding time off:", error);
    return { success: false, error: "Failed to add time off" };
  }
}

/**
 * Take back some time off (they can be booked on those days again). Only for someone working at your branch,
 * and, like adding it, only if you're above them at every branch they work at (never your own, unless you're the
 * org owner).
 */
export async function removeTimeOff(id: string): Promise<ActionResult<void>> {
  const authResult = await checkAuth("schedules:delete");
  if (!authResult) return { success: false, error: "Unauthorized" };
  if (!z.string().min(1).safeParse(id).success) return { success: false, error: "Invalid request" };
  try {
    if (!authResult.isSuperAdmin && !(await isModuleEnabled(authResult.salonId, "schedules"))) return { success: false, error: "Schedules is not enabled for this salon." };
    // Only time off recorded in your organization
    const row = await prisma.timeOff.findFirst({ where: { id, salon: sameOrganizationAs(authResult.salonId) }, select: { staffId: true, startDate: true, endDate: true } });
    const member = row && (await prisma.userSalon.findFirst({ where: { userId: row.staffId, salonId: authResult.salonId, isActive: true }, select: { user: { select: { firstName: true } } } }));
    if (!row || !member) return { success: false, error: "Time off not found" };
    const [places, mine] = await Promise.all([placesOf(prisma, row.staffId), authResult.isSuperAdmin ? "" : placesOf(prisma, authResult.userId)]);
    const refusal = await everyBranchRefusal(authResult, { id: row.staffId, firstName: member.user.firstName });
    if (refusal) return { success: false, error: refusal };
    const outcome = await prisma.$transaction(async (tx): Promise<{ refused: string } | "gone" | "removed"> => {
      const changed = await stillAsJudged(tx, authResult, row.staffId, places, mine); // as judged until it's removed
      if (changed) return { refused: changed };
      return (await tx.timeOff.deleteMany({ where: { id } })).count === 0 ? "gone" : "removed";
    });
    if (typeof outcome === "object") return { success: false, error: outcome.refused };
    // Someone else removed it meanwhile: it's gone, as asked (their removal is the one logged)
    if (outcome === "gone") return { success: true, data: undefined };
    await logAudit({
      action: "TIME_OFF_REMOVED",
      entityType: "TimeOff",
      entityId: id,
      userId: authResult.userId,
      userRole: authResult.role,
      salonId: authResult.salonId,
      details: { staffId: row.staffId, from: asDay(row.startDate), to: asDay(row.endDate) },
    });
    revalidatePath(`/dashboard/staff/${row.staffId}`);
    revalidatePath("/dashboard/appointments");
    return { success: true, data: undefined };
  } catch (error) {
    console.error("Error removing time off:", error);
    return { success: false, error: "Failed to remove time off" };
  }
}

/** May the signed-in person add, or remove, time off at the branch they're using? */
export async function timeOffPermissions(): Promise<{ canAdd: boolean; canRemove: boolean }> {
  const authResult = await checkAuth("staff:view");
  if (!authResult) return { canAdd: false, canRemove: false };
  try {
    const on = authResult.isSuperAdmin || (await isModuleEnabled(authResult.salonId, "schedules"));
    const can = (p: string): Promise<boolean> => hasPermission(authResult.roleId, p, authResult.isSuperAdmin, authResult.salonId, authResult.userId);
    const [add, remove] = await Promise.all([can("schedules:create"), can("schedules:delete")]);
    return { canAdd: on && add, canRemove: on && remove };
  } catch (error) {
    console.error("Error checking time-off permissions:", error);
    return { canAdd: false, canRemove: false }; // when unsure, offer neither
  }
}

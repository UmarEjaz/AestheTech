"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { schedulesVisibleLater } from "@/lib/schedule-visibility";
import { prisma } from "@/lib/prisma";
import { auditActor } from "@/lib/effective-actor";
import { checkAuth, checkAuthBasic, type AuthResult } from "@/lib/auth-helpers";
import { hasPermission } from "@/lib/permissions";
import {
  scheduleSchema,
  weekScheduleSchema,
  ALL_DAYS_OFF_MESSAGE,
  LAST_SHIFT_MESSAGE,
  ScheduleFormData,
  WeekScheduleFormData,
} from "@/lib/validations/schedule";
import { Prisma, ShiftType } from "@prisma/client";
import { ActionResult } from "@/lib/types";
import { logAudit } from "./audit";
import { isModuleEnabled } from "./modules";
import { DAY_NAMES, timeToMinutes, checkScheduleConflictTx, assertNoClashElsewhere, lockStaffSchedule, ScheduleRefusal, overlapRefusal, refusalText, shiftsOverlappingElsewhere } from "@/lib/schedule-conflicts";

// Include relations for schedule list
const scheduleListInclude = Prisma.validator<Prisma.ScheduleInclude>()({
  staff: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
    },
  },
});

export type ScheduleListItem = Prisma.ScheduleGetPayload<{
  include: typeof scheduleListInclude;
}>;

// Get all schedules (optionally filtered by staff)
export async function getSchedules(params: {
  staffId?: string;
  dayOfWeek?: number;
} = {}): Promise<ActionResult<ScheduleListItem[]>> {
  const authResult = await checkAuth("schedules:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const { staffId, dayOfWeek } = params;

  const where: Prisma.ScheduleWhereInput = {
    salonId: authResult.salonId,
    ...(staffId && { staffId }),
    ...(dayOfWeek !== undefined && { dayOfWeek }),
  };

  try {
    const schedules = await prisma.schedule.findMany({
      where,
      include: scheduleListInclude,
      orderBy: [{ staffId: "asc" }, { dayOfWeek: "asc" }],
    });

    return { success: true, data: schedules };
  } catch (error) {
    console.error("Error fetching schedules:", error);
    return { success: false, error: "Failed to fetch schedules" };
  }
}

// Get schedule for a specific staff member
export async function getStaffSchedule(staffId: string): Promise<ActionResult<ScheduleListItem[]>> {
  const authResult = await checkAuth("schedules:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    const schedules = await prisma.schedule.findMany({
      where: { staffId, salonId: authResult.salonId },
      include: scheduleListInclude,
      orderBy: { dayOfWeek: "asc" },
    });

    return { success: true, data: schedules };
  } catch (error) {
    console.error("Error fetching staff schedule:", error);
    return { success: false, error: "Failed to fetch staff schedule" };
  }
}

// Get single schedule entry
export async function getSchedule(id: string): Promise<ActionResult<ScheduleListItem>> {
  const authResult = await checkAuth("schedules:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    const schedule = await prisma.schedule.findUnique({
      where: { id },
      include: scheduleListInclude,
    });

    if (!schedule || schedule.salonId !== authResult.salonId) {
      return { success: false, error: "Schedule not found" };
    }

    return { success: true, data: schedule };
  } catch (error) {
    console.error("Error fetching schedule:", error);
    return { success: false, error: "Failed to fetch schedule" };
  }
}

/** True for an active staff member who belongs to this salon, not just any user in any salon. */
async function isActiveStaffHere(staffId: string, salonId: string, db: Prisma.TransactionClient = prisma): Promise<boolean> {
  return (await db.user.count({ where: { id: staffId, isActive: true, isSuperAdmin: false, userSalons: { some: { salonId, isActive: true } } } })) > 0;
}

/** Checked again under the person's shift lock: a removal from this branch (which takes the same lock to clear
 *  their shifts here) may have finished since the first check, and must not be followed by new shifts here. */
async function assertStillHere(tx: Prisma.TransactionClient, staffId: string, salonId: string): Promise<void> {
  if (!(await isActiveStaffHere(staffId, salonId, tx))) throw new ScheduleRefusal("Staff member not found or inactive");
}

const WEEK_CHANGED = "Someone else changed these working hours since you opened them, so nothing was saved. Close this, refresh the page and try again.";
/** A week of shifts, the same however its rows are ordered. */
const weekKey = (week: ReadonlyArray<{ dayOfWeek: number; startTime: string; endTime: string; shiftType: string; isAvailable: boolean }>): string =>
  week.map((s) => `${s.dayOfWeek}|${s.startTime}|${s.endTime}|${s.shiftType}|${s.isAvailable}`).sort().join(",");
const SWITCHED_BRANCH = "You've switched to another branch since this page was opened, so nothing was saved. Refresh the page and try again.";
/** Opened at one branch (`forSalonId`): never saved to another one switched to since. */
const switchedBranch = (salonId: string, forSalonId: unknown): boolean => forSalonId !== undefined && (!z.string().safeParse(forSalonId).success || forSalonId !== salonId);

// Create a single schedule entry
export async function createSchedule(data: ScheduleFormData, forSalonId?: string): Promise<ActionResult<ScheduleListItem>> {
  const authResult = await checkAuth("schedules:create");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }
  if (switchedBranch(authResult.salonId, forSalonId)) return { success: false, error: SWITCHED_BRANCH };

  const validationResult = scheduleSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { staffId, dayOfWeek, startTime, endTime, shiftType, isAvailable } = validationResult.data;

  try {
    if (!(await isActiveStaffHere(staffId, authResult.salonId))) {
      return { success: false, error: "Staff member not found or inactive" };
    }

    // Atomic conflict check + create inside a transaction
    const schedule = await prisma.$transaction(async (tx) => {
      const conflict = await checkScheduleConflictTx(tx, authResult.salonId, staffId, dayOfWeek, startTime, endTime, undefined, isAvailable); // takes their lock
      if (conflict.hasConflict) {
        throw overlapRefusal("Schedule overlaps with existing shift", conflict);
      }
      await assertStillHere(tx, staffId, authResult.salonId);

      const created = await tx.schedule.create({
        data: {
          salonId: authResult.salonId,
          staffId,
          dayOfWeek,
          startTime,
          endTime,
          shiftType,
          isAvailable,
        },
        include: scheduleListInclude,
      });
      await assertWorkingWeekLeft(tx, staffId, authResult.salonId, false); // a lone day off would leave them never bookable
      return created;
    });

    await logAudit({
      action: "SCHEDULE_CREATED",
      entityType: "Schedule",
      entityId: schedule.id,
      ...auditActor(authResult),
      details: { staffId, dayOfWeek, startTime, endTime, shiftType },
    });

    revalidatePath("/dashboard/schedules");
    return { success: true, data: schedule };
  } catch (error) {
    if (error instanceof ScheduleRefusal) return { success: false, error: await refusalText(error, schedulesVisibleLater(authResult)) }; // a normal refusal, not a fault
    console.error("Error creating schedule:", error);
    return { success: false, error: "Failed to create schedule" };
  }
}

// Update a schedule entry
export async function updateSchedule(
  id: string,
  data: ScheduleFormData
): Promise<ActionResult<ScheduleListItem>> {
  const authResult = await checkAuth("schedules:update");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = scheduleSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { startTime, endTime, shiftType, isAvailable } = validationResult.data;

  try {
    // Atomic conflict check + update inside a transaction
    const schedule = await prisma.$transaction(async (tx) => {
      // Whose shift it is, then their lock, then the shift again: another save may have changed it meanwhile.
      const owner = await tx.schedule.findUnique({ where: { id, salonId: authResult.salonId }, select: { staffId: true } });
      if (owner) await lockStaffSchedule(tx, owner.staffId);
      const existing = await tx.schedule.findUnique({
        where: { id, salonId: authResult.salonId },
      });

      if (!existing) {
        throw new ScheduleRefusal("Schedule not found");
      }

      const conflict = await checkScheduleConflictTx(tx, authResult.salonId, existing.staffId, existing.dayOfWeek, startTime, endTime, id, isAvailable); // turning it back on is checked here
      if (conflict.hasConflict) {
        throw overlapRefusal("Schedule overlaps with existing shift", conflict);
      }

      const updated = await tx.schedule.update({
        where: { id, salonId: authResult.salonId },
        data: {
          startTime,
          endTime,
          shiftType,
          isAvailable,
        },
        include: scheduleListInclude,
      });
      await assertWorkingWeekLeft(tx, existing.staffId, authResult.salonId); // e.g. "Mark Off" on their last working day
      return updated;
    });

    await logAudit({
      action: "SCHEDULE_UPDATED",
      entityType: "Schedule",
      entityId: id,
      ...auditActor(authResult),
      details: { startTime, endTime, shiftType },
    });

    revalidatePath("/dashboard/schedules");
    return { success: true, data: schedule };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") return { success: false, error: "Schedule not found" }; // deleted meanwhile
    if (error instanceof ScheduleRefusal) return { success: false, error: await refusalText(error, schedulesVisibleLater(authResult)) }; // a normal refusal, not a fault
    console.error("Error updating schedule:", error);
    return { success: false, error: "Failed to update schedule" };
  }
}

/**
 * The one rule every shift save ends with: checked on their week here as it will be saved (inside the save, after
 * the change), so it holds however the change was made, today's buttons or a new one. Someone with hours here
 * keeps a working day: no shifts at all would mean "no hours set" (bookable any time the salon is open), and only
 * days off would mean never bookable. `hadShifts`: they had shifts here before this save.
 */
async function assertWorkingWeekLeft(tx: Prisma.TransactionClient, staffId: string, salonId: string, hadShifts = true): Promise<void> {
  const left = await tx.schedule.findMany({ where: { staffId, salonId }, select: { isAvailable: true } });
  if (left.length === 0) {
    if (hadShifts) throw new ScheduleRefusal(LAST_SHIFT_MESSAGE);
    return;
  }
  if (!left.some((x) => x.isAvailable)) throw new ScheduleRefusal(ALL_DAYS_OFF_MESSAGE);
}

// Delete a schedule entry
export async function deleteSchedule(id: string): Promise<ActionResult<void>> {
  const authResult = await checkAuth("schedules:delete");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    const schedule = await prisma.$transaction(async (tx) => {
      const row = await tx.schedule.findUniqueOrThrow({ where: { id, salonId: authResult.salonId }, select: { id: true, staffId: true, isAvailable: true } });
      await lockStaffSchedule(tx, row.staffId); // two removals at once can't both pass the check below
      const deleted = await tx.schedule.delete({
        where: { id, salonId: authResult.salonId },
        select: { staffId: true, dayOfWeek: true, startTime: true, endTime: true },
      });
      await assertWorkingWeekLeft(tx, row.staffId, authResult.salonId);
      return deleted;
    });

    await logAudit({
      action: "SCHEDULE_DELETED",
      entityType: "Schedule",
      entityId: id,
      ...auditActor(authResult),
      details: { staffId: schedule.staffId, dayOfWeek: schedule.dayOfWeek },
    });

    revalidatePath("/dashboard/schedules");
    return { success: true, data: undefined };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") return { success: false, error: "Schedule not found" };
    if (error instanceof ScheduleRefusal) return { success: false, error: await refusalText(error, schedulesVisibleLater(authResult)) }; // a normal refusal, not a fault
    console.error("Error deleting schedule:", error);
    return { success: false, error: "Failed to delete schedule" };
  }
}

/** For the Schedules page: the shifts here that overlap shifts at another branch (after a timezone change), worked out fresh each time. */
export async function getShiftOverlaps(): Promise<ActionResult<{ clashes: string[]; more: number }>> {
  const authResult = await checkAuth("schedules:view");
  if (!authResult) return { success: false, error: "You don't have permission to do this." };
  try {
    const settings = await prisma.settings.findUnique({ where: { salonId: authResult.salonId }, select: { timezone: true } });
    const describes = schedulesVisibleLater(authResult); // another branch's shifts: described only where you may see them
    return { success: true, data: await shiftsOverlappingElsewhere(prisma, authResult.salonId, settings?.timezone || "UTC", { max: Infinity, describes }) }; // all of them, to fix
  } catch (error) {
    console.error("Error checking shifts that overlap another branch:", error);
    return { success: false, error: "Couldn't check for overlapping shifts" };
  }
}

// Get staff members with their schedules
export async function getStaffWithSchedules(): Promise<ActionResult<{
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  role: string;
  roleLabel?: string;
  schedules: {
    id: string;
    dayOfWeek: number;
    startTime: string;
    endTime: string;
    shiftType: ShiftType;
    isAvailable: boolean;
  }[];
}[]>> {
  const authResult = await checkAuth("schedules:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    // Resolve staff via branch membership (UserSalon). `User.salonId` is volatile (it's
    // the user's last-used branch), so it can't be used to determine who works here.
    // Pulling the role from UserSalon also gives us this user's role AT THIS BRANCH.
    const userSalons = await prisma.userSalon.findMany({
      where: {
        salonId: authResult.salonId,
        isActive: true,
        user: { isActive: true, isSuperAdmin: false },
      },
      select: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            schedules: {
              where: { salonId: authResult.salonId },
              select: {
                id: true,
                dayOfWeek: true,
                startTime: true,
                endTime: true,
                shiftType: true,
                isAvailable: true,
              },
              orderBy: { dayOfWeek: "asc" },
            },
          },
        },
        roleDefinition: { select: { name: true, slug: true } },
      },
      distinct: ["userId"],
      orderBy: { user: { firstName: "asc" } },
    });

    const staff = userSalons.map((us) => ({
      id: us.user.id,
      firstName: us.user.firstName,
      lastName: us.user.lastName,
      email: us.user.email,
      role: us.roleDefinition?.slug ?? "",
      roleLabel: us.roleDefinition?.name ?? undefined,
      schedules: us.user.schedules,
    }));

    return { success: true, data: staff };
  } catch (error) {
    console.error("Error fetching staff with schedules:", error);
    return { success: false, error: "Failed to fetch staff schedules" };
  }
}

/** Asked first by the week saves, so someone with no say over schedules learns nothing and holds no lock. */
async function mayChangeSchedules(auth: AuthResult): Promise<boolean> {
  for (const permission of ["schedules:create", "schedules:update", "schedules:delete"]) {
    if (await hasPermission(auth.roleId || null, permission, auth.isSuperAdmin, auth.salonId, auth.userId)) return true;
  }
  return false;
}

/**
 * Replacing a person's week needs "update" for days they already have a shift here, "create" for new days,
 * and "delete" for days that lose their shifts. Which days those are is read inside the save, after their
 * lock, so a save that finished while this one waited counts. Throws a ScheduleRefusal naming what's missing.
 */
type SchedulePermissions = { update: boolean; create: boolean; delete: boolean };

/**
 * Asked before the save opens: the permission check reads the database on its own connection, and waiting for one
 * from inside the save could stall it when only one connection is free.
 */
async function schedulePermissions(auth: AuthResult): Promise<SchedulePermissions> {
  const can = (permission: string): Promise<boolean> => hasPermission(auth.roleId || null, permission, auth.isSuperAdmin, auth.salonId, auth.userId);
  const [update, create, del] = await Promise.all([can("schedules:update"), can("schedules:create"), can("schedules:delete")]);
  return { update, create, delete: del };
}

function assertWeekSavePermitted(
  current: ReadonlyArray<{ dayOfWeek: number }>,
  perms: SchedulePermissions,
  shifts: ReadonlyArray<{ dayOfWeek: number }>
): void {
  const haveDays = new Set(current.map((s) => s.dayOfWeek));
  const missing: string[] = [];
  if (shifts.some((s) => haveDays.has(s.dayOfWeek)) && !perms.update) missing.push("update schedules");
  if (shifts.some((s) => !haveDays.has(s.dayOfWeek)) && !perms.create) missing.push("create schedules");
  const dropped = [...haveDays].some((day) => !shifts.some((s) => s.dayOfWeek === day));
  if (dropped && !perms.delete) missing.push("delete schedules");
  if (missing.length > 0) throw new ScheduleRefusal(`You don't have permission to ${missing.join(", ").replace(/, ([^,]*)$/, " and $1")}`);
}

export async function setWeekSchedule(data: WeekScheduleFormData, forSalonId?: string): Promise<ActionResult<ScheduleListItem[]>> {
  const authResult = await checkAuthBasic();
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }
  if (switchedBranch(authResult.salonId, forSalonId)) return { success: false, error: SWITCHED_BRANCH };
  if (!authResult.isSuperAdmin && !(await isModuleEnabled(authResult.salonId, "schedules"))) {
    return { success: false, error: "Schedules is not enabled for this salon." };
  }

  const validationResult = weekScheduleSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { staffId, schedules, was } = validationResult.data;
  if (!(await mayChangeSchedules(authResult))) {
    return { success: false, error: "You don't have permission to change schedules" };
  }

  // Check for intra-batch overlaps
  for (let i = 0; i < schedules.length; i++) {
    for (let j = i + 1; j < schedules.length; j++) {
      if (schedules[i].dayOfWeek !== schedules[j].dayOfWeek) continue;
      const aStart = timeToMinutes(schedules[i].startTime);
      const aEnd = timeToMinutes(schedules[i].endTime);
      const bStart = timeToMinutes(schedules[j].startTime);
      const bEnd = timeToMinutes(schedules[j].endTime);
      if (aStart < bEnd && aEnd > bStart) {
        return {
          success: false,
          error: `Overlapping shifts on ${DAY_NAMES[schedules[i].dayOfWeek]}: ${schedules[i].startTime}-${schedules[i].endTime} and ${schedules[j].startTime}-${schedules[j].endTime}`,
        };
      }
    }
  }

  try {
    if (!(await isActiveStaffHere(staffId, authResult.salonId))) {
      return { success: false, error: "Staff member not found or inactive" };
    }

    const perms = await schedulePermissions(authResult);
    const createdSchedules = await prisma.$transaction(async (tx) => {
      await lockStaffSchedule(tx, staffId); // first, before touching their shifts
      await assertStillHere(tx, staffId, authResult.salonId);
      // Their week now, read under the lock: the check matches what's replaced, and it's the week the editor opened with
      const now = await tx.schedule.findMany({ where: { staffId, salonId: authResult.salonId }, select: { dayOfWeek: true, startTime: true, endTime: true, shiftType: true, isAvailable: true } });
      if (was && weekKey(now) !== weekKey(was)) throw new ScheduleRefusal(WEEK_CHANGED);
      assertWeekSavePermitted(now, perms, schedules);
      await tx.schedule.deleteMany({
        where: { staffId, salonId: authResult.salonId },
      });
      await assertNoClashElsewhere(tx, authResult.salonId, staffId, schedules);

      const results: ScheduleListItem[] = [];
      for (const schedule of schedules) {
        const created = await tx.schedule.create({
          data: {
            salonId: authResult.salonId,
            staffId,
            dayOfWeek: schedule.dayOfWeek,
            startTime: schedule.startTime,
            endTime: schedule.endTime,
            shiftType: schedule.shiftType,
            isAvailable: schedule.isAvailable,
          },
          include: scheduleListInclude,
        });
        results.push(created);
      }
      await assertWorkingWeekLeft(tx, staffId, authResult.salonId);
      return results;
    });

    await logAudit({
      action: "WEEK_SCHEDULE_SET",
      entityType: "Schedule",
      ...auditActor(authResult),
      details: { staffId, shiftsCount: createdSchedules.length },
    });

    revalidatePath("/dashboard/schedules");
    return { success: true, data: createdSchedules };
  } catch (error) {
    if (error instanceof ScheduleRefusal) return { success: false, error: await refusalText(error, schedulesVisibleLater(authResult)) }; // a normal mistake, not a fault
    console.error("Error setting week schedule:", error);
    return { success: false, error: "Failed to set week schedule" };
  }
}

// Copy schedule from one staff to another
export async function copySchedule(
  fromStaffId: string,
  toStaffId: string,
  forSalonId?: string
): Promise<ActionResult<ScheduleListItem[]>> {
  const authResult = await checkAuthBasic();
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }
  if (switchedBranch(authResult.salonId, forSalonId)) return { success: false, error: SWITCHED_BRANCH };
  if (!authResult.isSuperAdmin && !(await isModuleEnabled(authResult.salonId, "schedules"))) {
    return { success: false, error: "Schedules is not enabled for this salon." };
  }

  if (!(await mayChangeSchedules(authResult))) {
    return { success: false, error: "You don't have permission to change schedules" };
  }

  try {
    // Get source schedules
    const sourceSchedules = await prisma.schedule.findMany({
      where: { staffId: fromStaffId, salonId: authResult.salonId },
    });

    if (sourceSchedules.length === 0) {
      return { success: false, error: "Source staff has no schedules to copy" };
    }
    if (!(await isActiveStaffHere(toStaffId, authResult.salonId))) {
      return { success: false, error: "Staff member not found or inactive" };
    }

    // Atomic delete + copy inside a transaction
    const perms = await schedulePermissions(authResult);
    const copiedSchedules = await prisma.$transaction(async (tx) => {
      await lockStaffSchedule(tx, toStaffId); // first, before touching their shifts
      await assertStillHere(tx, toStaffId, authResult.salonId);
      assertWeekSavePermitted(await tx.schedule.findMany({ where: { staffId: toStaffId, salonId: authResult.salonId }, select: { dayOfWeek: true } }), perms, sourceSchedules);
      await tx.schedule.deleteMany({
        where: { staffId: toStaffId, salonId: authResult.salonId },
      });
      await assertNoClashElsewhere(tx, authResult.salonId, toStaffId, sourceSchedules);

      const copied = await Promise.all(
        sourceSchedules.map((schedule) =>
          tx.schedule.create({
            data: {
              salonId: authResult.salonId,
              staffId: toStaffId,
              dayOfWeek: schedule.dayOfWeek,
              startTime: schedule.startTime,
              endTime: schedule.endTime,
              shiftType: schedule.shiftType,
              isAvailable: schedule.isAvailable,
            },
            include: scheduleListInclude,
          })
        )
      );
      await assertWorkingWeekLeft(tx, toStaffId, authResult.salonId);
      return copied;
    });

    await logAudit({
      action: "SCHEDULE_COPIED",
      entityType: "Schedule",
      ...auditActor(authResult),
      details: { fromStaffId, toStaffId, shiftsCount: copiedSchedules.length },
    });

    revalidatePath("/dashboard/schedules");
    return { success: true, data: copiedSchedules };
  } catch (error) {
    if (error instanceof ScheduleRefusal) return { success: false, error: await refusalText(error, schedulesVisibleLater(authResult)) };
    console.error("Error copying schedule:", error);
    return { success: false, error: "Failed to copy schedule" };
  }
}

// Reassign a schedule to a different day (used by drag-and-drop)
export async function reassignSchedule(
  id: string,
  newDayOfWeek: number
): Promise<ActionResult<ScheduleListItem>> {
  const authResult = await checkAuth("schedules:update");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  if (newDayOfWeek < 0 || newDayOfWeek > 6) {
    return { success: false, error: "Invalid day of week" };
  }

  try {
    // Atomic conflict check + update inside a transaction
    const schedule = await prisma.$transaction(async (tx) => {
      // Whose shift it is, then their lock, then the shift again: another save may have changed it meanwhile.
      const owner = await tx.schedule.findUnique({ where: { id, salonId: authResult.salonId }, select: { staffId: true } });
      if (owner) await lockStaffSchedule(tx, owner.staffId);
      const existing = await tx.schedule.findUnique({
        where: { id, salonId: authResult.salonId },
      });

      if (!existing) {
        throw new ScheduleRefusal("Schedule not found");
      }

      const conflict = await checkScheduleConflictTx(
        tx,
        authResult.salonId,
        existing.staffId,
        newDayOfWeek,
        existing.startTime,
        existing.endTime,
        id,
        existing.isAvailable
      );
      if (conflict.hasConflict) {
        throw overlapRefusal("Cannot move: overlaps with existing shift", conflict);
      }

      return tx.schedule.update({
        where: { id, salonId: authResult.salonId },
        data: { dayOfWeek: newDayOfWeek },
        include: scheduleListInclude,
      });
    });

    await logAudit({
      action: "SCHEDULE_REASSIGNED",
      entityType: "Schedule",
      entityId: id,
      ...auditActor(authResult),
      details: { newDayOfWeek },
    });

    revalidatePath("/dashboard/schedules");
    return { success: true, data: schedule };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") return { success: false, error: "Schedule not found" }; // deleted meanwhile
    if (error instanceof ScheduleRefusal) return { success: false, error: await refusalText(error, schedulesVisibleLater(authResult)) }; // a normal refusal, not a fault
    console.error("Error reassigning schedule:", error);
    return { success: false, error: "Failed to reassign schedule" };
  }
}

// Get schedule availability for a specific date (considering day of week)
export async function getAvailabilityForDate(date: Date): Promise<ActionResult<{
  staffId: string;
  staffName: string;
  startTime: string;
  endTime: string;
  isAvailable: boolean;
}[]>> {
  const authResult = await checkAuth("schedules:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const dayOfWeek = date.getDay();

  try {
    const schedules = await prisma.schedule.findMany({
      where: { dayOfWeek, salonId: authResult.salonId },
      include: {
        staff: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    });

    const availability = schedules.map((schedule) => ({
      staffId: schedule.staffId,
      staffName: `${schedule.staff.firstName} ${schedule.staff.lastName}`,
      startTime: schedule.startTime,
      endTime: schedule.endTime,
      isAvailable: schedule.isAvailable,
    }));

    return { success: true, data: availability };
  } catch (error) {
    console.error("Error fetching availability:", error);
    return { success: false, error: "Failed to fetch availability" };
  }
}

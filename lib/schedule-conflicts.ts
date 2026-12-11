import "server-only";
import type { Prisma } from "@prisma/client";

// Overlap rules for staff shifts. One person can't work two shifts at once, at any branch, so these look
// at all of the person's shifts, not only the current branch's.

export const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function timeToMinutes(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

/**
 * Lock one person's shifts until the transaction ends, so two saves for them (say, managers at two branches
 * at once) run one after the other: the second waits, then sees the first one's shifts. Take it FIRST in a
 * transaction, before reading or deleting any of their shifts, or two saves can deadlock or act on a stale
 * copy. Taking it again later in the same transaction is harmless.
 */
export async function lockStaffSchedule(tx: Prisma.TransactionClient, staffId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"staff-schedule"}), hashtext(${staffId}))`;
}

/** Check for schedule time overlap — accepts a Prisma transaction client for atomic operations. Takes the
 *  person's lock (above) too, in case the caller hasn't. */
export async function checkScheduleConflictTx(
  tx: Prisma.TransactionClient,
  staffId: string,
  dayOfWeek: number,
  startTime: string,
  endTime: string,
  excludeId?: string
): Promise<{ hasConflict: boolean; conflictWith?: string }> {
  await lockStaffSchedule(tx, staffId);
  const startMinutes = timeToMinutes(startTime);
  const endMinutes = timeToMinutes(endTime);

  const existing = await tx.schedule.findMany({
    where: {
      staffId,
      dayOfWeek,
      ...(excludeId && { id: { not: excludeId } }),
    },
    include: { salon: { select: { name: true } } },
  });

  for (const schedule of existing) {
    const existStart = timeToMinutes(schedule.startTime);
    const existEnd = timeToMinutes(schedule.endTime);

    // Check overlap: two ranges overlap if start < otherEnd AND end > otherStart
    if (startMinutes < existEnd && endMinutes > existStart) {
      return {
        hasConflict: true,
        conflictWith: `${schedule.startTime} - ${schedule.endTime} on ${DAY_NAMES[dayOfWeek]} at ${schedule.salon.name}`,
      };
    }
  }

  return { hasConflict: false };
}

/** A normal refusal of a schedule save (not a fault): its message is safe to show as is. */
export class ScheduleRefusal extends Error {}

/**
 * For the bulk paths (set a week, copy a week), called inside the transaction after taking the person's lock
 * and then removing this branch's shifts for them: anything they still overlap is a shift at another branch.
 */
export async function assertNoClashElsewhere(
  tx: Prisma.TransactionClient,
  staffId: string,
  shifts: ReadonlyArray<{ dayOfWeek: number; startTime: string; endTime: string }>
): Promise<void> {
  for (const shift of shifts) {
    const conflict = await checkScheduleConflictTx(tx, staffId, shift.dayOfWeek, shift.startTime, shift.endTime);
    if (conflict.hasConflict) {
      throw new ScheduleRefusal(`This overlaps a shift they already have (${conflict.conflictWith}).`);
    }
  }
}

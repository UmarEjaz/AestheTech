import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { activeMemberAt, bookableStaffAt, pastStaffAfter } from "@/lib/bookable-staff";
import { refusalIn } from "@/lib/staff-hours";
import { computeSegments, type Segment } from "@/lib/appointment-segments";

export const NOT_A_PROVIDER = "Staff member not found, inactive, or doesn't take bookings";

/**
 * Checks every staff id is someone who can be booked at the branch: works there, active, and takes bookings
 * there. `familiar` = who is on, or had, the booking being changed: they may stay on or go back to it even if
 * they no longer take new bookings, as long as they still work at the branch. Used by single bookings and
 * repeat bookings alike, so both follow the same rule.
 */
export async function verifyStaffProviders(
  staffIds: string[],
  salonId: string,
  familiar: string[] = []
): Promise<{ ok: true } | { ok: false; error: string }> {
  const valid = await prisma.userSalon.findMany({
    where: { userId: { in: staffIds }, ...(familiar.length > 0 ? { OR: [bookableStaffAt(salonId), { ...activeMemberAt(salonId), userId: { in: familiar } }] } : bookableStaffAt(salonId)) },
    select: { userId: true },
  });
  const validIds = new Set(valid.map((v) => v.userId));
  return staffIds.every((sid) => validIds.has(sid)) ? { ok: true } : { ok: false, error: NOT_A_PROVIDER };
}

/** Someone on the booking was removed from the branch while it was being saved. */
export class StaffGone extends Error {
  constructor() {
    super("Someone on this booking no longer works at this branch. Refresh the page and pick someone else.");
  }
}

/**
 * Inside a booking's save: refuses (StaffGone) unless all these people still work at the branch, and holds their
 * place there until the save ends. Removing someone from a branch holds the same place before counting their
 * bookings, so whichever comes second sees the other: the removal sees the new booking, or the booking sees the
 * removal (when the removal lands after a strict save started, the database stops that save and it is tried
 * again). A shared hold: bookings for the same person don't wait on each other.
 */
export async function holdStaffAtBranch(tx: Prisma.TransactionClient, staffIds: string[], salonId: string, slices: Segment[] = [], hoursToo = true): Promise<void> {
  const ids = [...new Set(staffIds)];
  if (ids.length === 0) return;
  // Their account too: switching it off, or saving time off or hours for them (all write it), waits for this save or stops it
  const held = await tx.$queryRaw<{ userId: string }[]>`SELECT us."userId" FROM user_salons us JOIN users u ON u.id = us."userId" WHERE us."userId" IN (${Prisma.join(ids)}) AND us."salonId" = ${salonId} AND us."isActive" = true AND u."isActive" = true FOR SHARE`;
  if (held.length !== ids.length) throw new StaffGone();
  // Held, so read through this save: time off and hours saved before it are seen (one saved after waits for it).
  // `slices`: the parts checked before the save (their service time); `hoursToo` false: time off only (a reopened booking)
  const off = await refusalIn(salonId, slices, tx, hoursToo);
  if (off) throw new StaffAway(off);
}

/** One of the people is off, or not working, then (time off or hours saved while the booking was being made): the message says who and when. */
export class StaffAway extends Error {}

/**
 * Who has had this booking, with anyone this change takes off it, as it stands inside the save: its row is held first,
 * so a reassignment that landed since it was read is counted, and one landing now waits. Null when nobody comes off it.
 */
export async function pastStaffNow(tx: Prisma.TransactionClient, appointmentId: string, after: string[]): Promise<string[] | null> {
  return (await bookingNow(tx, appointmentId, after))?.pastStaffIds ?? null;
}

/**
 * The booking as it stands inside the save (its row held first, so a change landing now waits): who has had it, as
 * pastStaffNow, and its time, people, service lines and whether it's since been completed or cancelled, so an edit read before can tell whether someone else changed it since.
 */
export async function bookingNow(tx: Prisma.TransactionClient, appointmentId: string, after: string[]): Promise<{ pastStaffIds: string[] | null; slices: Segment[]; lineIds: string[]; closed: boolean; status: string } | null> {
  await tx.$queryRaw`SELECT 1 FROM appointments WHERE id = ${appointmentId} FOR UPDATE`;
  const now = await tx.appointment.findUnique({ where: { id: appointmentId }, select: { startTime: true, status: true, pastStaffIds: true, services: { orderBy: { order: "asc" }, select: { id: true, staffId: true, duration: true } } } });
  if (!now) return null;
  return { pastStaffIds: pastStaffAfter(now.pastStaffIds, now.services.map((s) => s.staffId), after), slices: computeSegments(now.startTime.getTime(), now.services), lineIds: now.services.map((s) => s.id), closed: now.status === "COMPLETED" || now.status === "CANCELLED", status: now.status };
}

/** Same people at the same times, in the same order. */
export const sameSlices = (a: Segment[], b: Segment[]): boolean =>
  a.length === b.length && a.every((s, i) => s.staffId === b[i].staffId && s.startMs === b[i].startMs && s.endMs === b[i].endMs);

/** The same service lines, in the same order: an edit that replaced them leaves the ones read gone, so they can't be updated. */
export const sameLines = (now: string[], read: { id: string }[]): boolean => now.join() === read.map((l) => l.id).join();

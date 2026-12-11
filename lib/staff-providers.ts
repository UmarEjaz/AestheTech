import "server-only";
import { prisma } from "@/lib/prisma";
import { activeMemberAt, bookableStaffAt } from "@/lib/bookable-staff";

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

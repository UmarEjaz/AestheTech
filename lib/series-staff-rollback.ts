import "server-only";
import { prisma } from "@/lib/prisma";
import { bookableStaffAt } from "@/lib/bookable-staff";
import { holdStaffAtBranch, StaffGone } from "@/lib/staff-providers";

/**
 * A series edit to a new person (`to`) stopped partway, as they were found removed from the branch: puts the series
 * back to its person before (`from`), held meanwhile. Only if it's still on `to` (not changed meanwhile), and only if
 * `from` can still be booked here. Returns whether it went back; if not, it's still on `to`, who can't be booked here.
 */
export async function putSeriesBack(seriesId: string, from: string, to: string, salonId: string): Promise<boolean> {
  try {
    return await prisma.$transaction(async (tx) => {
      await holdStaffAtBranch(tx, [from], salonId);
      if (!(await tx.userSalon.count({ where: { userId: from, ...bookableStaffAt(salonId) } }))) return false;
      await tx.recurringAppointmentSeries.updateMany({ where: { id: seriesId, staffId: to }, data: { staffId: from } });
      return true;
    });
  } catch (e) {
    // The bookings already changed are still said and logged by the caller
    if (!(e instanceof StaffGone)) console.error("Couldn't put the series back to its person:", e);
    return false;
  }
}

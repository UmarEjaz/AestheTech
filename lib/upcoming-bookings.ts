import "server-only";
import type { Prisma } from "@prisma/client";

/**
 * A person's bookings at one branch that haven't happened yet: not finished, cancelled or a no-show, not over
 * yet, with at least one live service done by them. Shared by the list on the profile and the check that stops
 * someone being taken off a branch while they still have such bookings there, so both always agree.
 */
export function upcomingBookingsWhere(userId: string, salonId: string, now: Date): Prisma.AppointmentWhereInput {
  return {
    salonId,
    status: { in: ["SCHEDULED", "CONFIRMED", "IN_PROGRESS"] },
    endTime: { gte: now },
    services: { some: { staffId: userId, active: true } },
  };
}

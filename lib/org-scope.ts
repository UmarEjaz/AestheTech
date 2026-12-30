import type { Prisma } from "@prisma/client";

/**
 * A salon in the same organization as `salonId` (its main salon or any branch), in one filter. A person can
 * work at several branches and is the same person at each: they're busy, or off, at all of them. Never
 * matches another organization the person may also work for.
 */
export function sameOrganizationAs(salonId: string): Prisma.SalonWhereInput {
  return {
    OR: [
      { id: salonId }, // this salon
      { parentSalonId: salonId }, // its branches, if it's the main salon
      { branches: { some: { id: salonId } } }, // its main salon, if it's a branch
      { parentSalon: { branches: { some: { id: salonId } } } }, // the other branches of its main salon
    ],
  };
}

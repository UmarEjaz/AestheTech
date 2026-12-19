import "server-only";
import { prisma } from "@/lib/prisma";

/** Someone next to this person in the branch's staff list. */
export interface StaffNeighbour {
  id: string;
  name: string;
}
export interface StaffNeighbours {
  previous: StaffNeighbour | null;
  next: StaffNeighbour | null;
  /** Where this person is in the list (1 = first), and how many there are. */
  position: number;
  total: number;
}

const select = { user: { select: { id: true, firstName: true, lastName: true } } } as const;
const asNeighbour = (row: { user: { id: string; firstName: string; lastName: string } } | null): StaffNeighbour | null =>
  row ? { id: row.user.id, name: `${row.user.firstName} ${row.user.lastName}` } : null;

/**
 * The people before and after someone in the branch's staff list, in the list's own order (newest first, then
 * by id). A few small indexed lookups, however long the list. Null when they aren't on this branch's list.
 */
export async function staffNeighbours(salonId: string, userId: string): Promise<StaffNeighbours | null> {
  const members = { salonId, isActive: true, user: { isSuperAdmin: false } } as const;
  const me = await prisma.userSalon.findFirst({ where: { ...members, userId }, select: { user: { select: { createdAt: true } } } });
  if (!me) return null;
  const at = me.user.createdAt;
  // Earlier in the list = joined later (or the same moment with a larger id)
  const before = { ...members, user: { isSuperAdmin: false, OR: [{ createdAt: { gt: at } }, { createdAt: at, id: { gt: userId } }] } };
  const after = { ...members, user: { isSuperAdmin: false, OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: userId } }] } };
  const [previous, next, ahead, total] = await Promise.all([
    prisma.userSalon.findFirst({ where: before, orderBy: [{ user: { createdAt: "asc" } }, { user: { id: "asc" } }], select }),
    prisma.userSalon.findFirst({ where: after, orderBy: [{ user: { createdAt: "desc" } }, { user: { id: "desc" } }], select }),
    prisma.userSalon.count({ where: before }),
    prisma.userSalon.count({ where: members }),
  ]);
  return { previous: asNeighbour(previous), next: asNeighbour(next), position: ahead + 1, total };
}

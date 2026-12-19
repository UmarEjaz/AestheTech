"use server";

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { checkAuth } from "@/lib/auth-helpers";
import { userSearchSchema, type UserSearchParams } from "@/lib/validations/user";
import { ActionResult } from "@/lib/types";
import { branchAuthorities, loadOrg } from "@/lib/branch-authority";
import { SYSTEM_ROLES } from "@/lib/roles";

export type UserListItem = {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string | null;
  role: string;        // Slug (e.g., "owner") — their role at the branch you're using
  roleName: string;    // Display name (e.g., "Owner") — for UI
  roleColor: string;   // Hex color (e.g., "#9333EA") — for badge styling
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  /** You're the organization's owner and they aren't a co-owner: you may change them whatever their role here. */
  orgOwnerOver: boolean;
  _count: {
    appointments: number;
    sales: number;
  };
};

export type StaffListPage = { users: UserListItem[]; total: number; page: number; totalPages: number };

/**
 * The staff list: the people at the branch you're using, with their role there. To see another branch's people,
 * switch branch. Counts are for this branch.
 */
export async function getUsers(params: UserSearchParams = {}): Promise<ActionResult<StaffListPage>> {
  const authResult = await checkAuth("staff:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }
  const parsed = userSearchSchema.safeParse(params);
  if (!parsed.success) return { success: false, error: "Invalid request" };

  const { query, role, isActive, page = 1, limit = 10 } = parsed.data;
  const here = authResult.salonId;
  const skip = (page - 1) * limit;

  try {
    // Membership comes from UserSalon, never the volatile User.salonId (their last-used branch)
    const where: Prisma.UserWhereInput = {
      isSuperAdmin: false, // platform-level super admins are never tenant staff
      ...(isActive !== undefined && { isActive }),
      userSalons: { some: { salonId: here, isActive: true, ...(role && { roleDefinitionId: role }) } },
      ...(query && {
        OR: [
          { firstName: { contains: query, mode: "insensitive" as const } },
          { lastName: { contains: query, mode: "insensitive" as const } },
          { email: { contains: query, mode: "insensitive" as const } },
          { phone: { contains: query } },
        ],
      }),
    };

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }], // same order as staffNeighbours
        skip,
        take: limit,
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          phone: true,
          isActive: true,
          createdAt: true,
          updatedAt: true,
          userSalons: {
            where: { salonId: here, isActive: true },
            select: { roleDefinition: { select: { slug: true, name: true, color: true } } },
          },
          _count: { select: { sales: { where: { salonId: here } } } },
        },
      }),
      prisma.user.count({ where }),
    ]);

    // Distinct appointments per person at this branch, in ONE query (counting service rows would count a
    // booking twice for someone doing two services in it)
    const userIds = users.map((u) => u.id);
    const apptCountRows =
      userIds.length > 0
        ? await prisma.$queryRaw<{ staffId: string; count: bigint }[]>`
            SELECT "staffId", COUNT(DISTINCT "appointmentId") AS count
            FROM "appointment_services"
            WHERE "salonId" = ${here} AND "staffId" IN (${Prisma.join(userIds)})
            GROUP BY "staffId"
          `
        : [];
    const apptCountByStaff = new Map(apptCountRows.map((r) => [r.staffId, Number(r.count)]));

    // The organization's owner may change anyone but a co-owner (an Owner of the main salon), whatever their
    // role here: the same rule the server applies, so the list offers what will work
    const org = userIds.length > 0 ? await loadOrg(here) : null;
    const youOwnOrg = org ? (await branchAuthorities(authResult, org.rootId, [here])).get(here)?.orgOwner === true : false;
    const coOwners = youOwnOrg && org
      ? new Set((await prisma.userSalon.findMany({
          where: { userId: { in: userIds }, salonId: org.rootId, isActive: true, roleDefinition: { isSystem: true, slug: SYSTEM_ROLES.OWNER } },
          select: { userId: true },
        })).map((m) => m.userId))
      : new Set<string>();

    const mapped: UserListItem[] = users.map((u) => {
      const main = u.userSalons[0];
      return {
        id: u.id,
        firstName: u.firstName,
        lastName: u.lastName,
        email: u.email,
        phone: u.phone,
        role: main?.roleDefinition.slug ?? "",
        roleName: main?.roleDefinition.name ?? "",
        roleColor: main?.roleDefinition.color ?? "#6B7280",
        isActive: u.isActive,
        createdAt: u.createdAt,
        updatedAt: u.updatedAt,
        orgOwnerOver: youOwnOrg && !coOwners.has(u.id),
        _count: { appointments: apptCountByStaff.get(u.id) ?? 0, sales: u._count.sales },
      };
    });

    return { success: true, data: { users: mapped, total, page, totalPages: Math.max(1, Math.ceil(total / limit)) } };
  } catch (error) {
    console.error("Error fetching users:", error);
    return { success: false, error: "Failed to fetch users" };
  }
}

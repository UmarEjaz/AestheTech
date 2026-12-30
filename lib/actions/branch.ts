"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { lockStaffPlaces } from "@/lib/branch-authority";
import { checkAuth } from "@/lib/auth-helpers";
import { ActionResult } from "@/lib/types";
import { branchSchema, BranchFormData } from "@/lib/validations/branch";
import { SYSTEM_ROLES } from "@/lib/roles";
import { logAudit } from "./audit";

/**
 * Get all salon IDs in the same organization as the given salon.
 * For standalone salons, returns just [salonId].
 * For multi-branch orgs, returns parent + all branch IDs.
 */
/**
 * Get the root salon ID for the organization (parent salon, or itself if standalone).
 * Used for org-scoped cache keys.
 */
export async function getOrgRootSalonId(salonId: string): Promise<string> {
  const salon = await prisma.salon.findUnique({
    where: { id: salonId },
    select: { parentSalonId: true },
  });
  return salon?.parentSalonId || salonId;
}

export async function getOrganizationSalonIds(salonId: string): Promise<string[]> {
  const salon = await prisma.salon.findUnique({
    where: { id: salonId },
    select: { id: true, parentSalonId: true },
  });

  if (!salon) return [salonId];

  const rootSalonId = salon.parentSalonId || salon.id;

  const orgSalons = await prisma.salon.findMany({
    where: {
      OR: [
        { id: rootSalonId },
        { parentSalonId: rootSalonId },
      ],
    },
    select: { id: true },
  });

  return orgSalons.length > 0 ? orgSalons.map((s) => s.id) : [salonId];
}

export type BranchListItem = {
  id: string;
  name: string;
  slug: string;
  address: string | null;
  phone: string | null;
  email: string | null;
  isActive: boolean;
  createdAt: Date;
  _count: { userSalons: number }; // people who work here (active memberships, super admins excluded)
};

/**
 * Get all branches in the same organization as the current salon.
 */
export async function getBranches(): Promise<ActionResult<BranchListItem[]>> {
  const authResult = await checkAuth("branches:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    // Find the current salon to determine the organization root
    const currentSalon = await prisma.salon.findUnique({
      where: { id: authResult.salonId },
      select: { id: true, parentSalonId: true },
    });

    if (!currentSalon) {
      return { success: false, error: "Salon not found" };
    }

    // The organization root is the parent salon, or the current salon if it has no parent
    const rootSalonId = currentSalon.parentSalonId || currentSalon.id;

    // Get all salons in this organization (root + branches)
    const branches = await prisma.salon.findMany({
      where: {
        OR: [
          { id: rootSalonId },
          { parentSalonId: rootSalonId },
        ],
      },
      select: {
        id: true,
        name: true,
        slug: true,
        address: true,
        phone: true,
        email: true,
        isActive: true,
        createdAt: true,
        _count: {
          select: { userSalons: { where: { isActive: true, user: { isSuperAdmin: false } } } },
        },
      },
      orderBy: { createdAt: "asc" },
    });

    return { success: true, data: branches as BranchListItem[] };
  } catch (error) {
    console.error("Error fetching branches:", error);
    return { success: false, error: "Failed to fetch branches" };
  }
}

/**
 * Create a new branch under the current salon's organization.
 */
export async function createBranch(
  data: BranchFormData
): Promise<ActionResult<{ id: string }>> {
  const authResult = await checkAuth("branches:create");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = branchSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { name, slug, address, phone, email } = validationResult.data;

  try {
    // Check slug uniqueness
    const existingSlug = await prisma.salon.findUnique({
      where: { slug },
    });
    if (existingSlug) {
      return { success: false, error: "A salon with this slug already exists" };
    }

    // Determine the parent salon ID
    const currentSalon = await prisma.salon.findUnique({
      where: { id: authResult.salonId },
      select: { id: true, parentSalonId: true, subscriptionStatus: true, subscriptionPlan: true },
    });

    if (!currentSalon) {
      return { success: false, error: "Current salon not found" };
    }

    const parentId = currentSalon.parentSalonId || currentSalon.id;

    // Look up the OWNER RoleDefinition ID (Owner is global — system roles share salonId=null)
    const ownerRoleDef = await prisma.roleDefinition.findFirst({
      where: { slug: SYSTEM_ROLES.OWNER, isSystem: true },
      select: { id: true },
    });
    if (!ownerRoleDef) {
      return { success: false, error: "System role OWNER not found" };
    }
    // The new branch belongs to the organization's owners, plus whoever created it. Not to a super admin
    // working inside the salon: they aren't one of its people, and the real owners would be left out.
    const orgOwners = await prisma.userSalon.findMany({
      where: { salonId: parentId, isActive: true, roleDefinitionId: ownerRoleDef.id, user: { isSuperAdmin: false } },
      select: { userId: true },
    });
    const ownerIds = [...new Set([...orgOwners.map((o) => o.userId), ...(authResult.isSuperAdmin ? [] : [authResult.userId])])];

    // Create branch salon with settings + per-salon default roles in a transaction
    const branch = await prisma.$transaction(async (tx) => {
      const newBranch = await tx.salon.create({
        data: {
          name,
          slug,
          address: address || null,
          phone: phone || null,
          email: email || null,
          parentSalonId: parentId,
          subscriptionStatus: currentSalon.subscriptionStatus,
          subscriptionPlan: currentSalon.subscriptionPlan,
        },
      });

      // Create default settings for the branch
      await tx.settings.create({
        data: {
          salonId: newBranch.id,
          salonName: name,
          salonAddress: address || null,
          salonPhone: phone || null,
          salonEmail: email || null,
        },
      });

      // Seed per-salon Admin/Staff/Receptionist roles for this branch.
      // Must happen inside the transaction so permission seeding (below) can resolve them.
      const { seedDefaultSalonRoles } = await import("@/lib/actions/role");
      await seedDefaultSalonRoles(newBranch.id, tx);

      // Give the owners (above) access to the new branch: each under their own lock (in a fixed order), and only if
      // still an owner then, so someone removed as owner meanwhile isn't made owner here
      for (const userId of [...ownerIds].sort()) await lockStaffPlaces(tx, userId);
      const stillOwners = await tx.userSalon.findMany({ where: { userId: { in: ownerIds }, salonId: parentId, isActive: true, roleDefinitionId: ownerRoleDef.id }, select: { userId: true } });
      const grant = ownerIds.filter((id) => id === authResult.userId || stillOwners.some((o) => o.userId === id));
      await tx.userSalon.createMany({ data: grant.map((userId) => ({ userId, salonId: newBranch.id, roleDefinitionId: ownerRoleDef.id })) });

      // Seed default permissions inside the same transaction so a failure here rolls back
      // everything — no half-built branch with rows but no permissions.
      const { seedPermissionsForSalon } = await import("@/lib/seed-permissions");
      await seedPermissionsForSalon(newBranch.id, tx);

      return newBranch;
    });

    await logAudit({
      action: "BRANCH_CREATED",
      entityType: "Salon",
      entityId: branch.id,
      userId: authResult.userId,
      userRole: authResult.role,
      salonId: parentId,
      details: { name, slug, parentSalonId: parentId },
    });

    revalidatePath("/dashboard/branches");

    return { success: true, data: { id: branch.id } };
  } catch (error) {
    console.error("Error creating branch:", error);
    return { success: false, error: "Failed to create branch" };
  }
}


"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { checkAuth } from "@/lib/auth-helpers";
import { ActionResult } from "@/lib/types";
import { branchAuthorities, branchPlaceRefusal, isCoOwner, loadOrg, mayAssignRole, mayManageMember, maySwitchOwnBookings } from "@/lib/branch-authority";
import { upcomingBookingsWhere } from "@/lib/upcoming-bookings";
import { orgUserWithPhone, phoneKey } from "@/lib/staff-identity";
import { logAudit } from "./audit";
import { lockStaffSchedule } from "@/lib/schedule-conflicts";

/** One branch of the organization, as the staff profile's Branches section shows it for one person. */
export interface StaffBranchRow {
  salonId: string;
  name: string;
  isMain: boolean;
  /** The branch the signed-in person is using now. */
  isCurrent: boolean;
  /** Their place there, or null when they don't work there. */
  membership: { roleId: string; roleName: string; isServiceProvider: boolean } | null;
  /** May the signed-in person change this row (add, change role, switch bookings, remove)? */
  canEdit: boolean;
  /** Changing your own row: only "Takes bookings", and only for an Owner there. */
  bookingOnly: boolean;
  /** Roles the signed-in person may give at this branch. */
  roles: { id: string; name: string; slug: string }[];
}

/** Roles that exist at these branches, in one query: the shared system ones plus each branch's own. */
async function rolesAtBranches(salonIds: string[]): Promise<(salonId: string) => { id: string; name: string; slug: string }[]> {
  const all = await prisma.roleDefinition.findMany({
    where: { OR: [{ salonId: null }, { salonId: { in: salonIds } }], isActive: true },
    select: { id: true, name: true, slug: true, salonId: true },
    orderBy: { hierarchyLevel: "desc" },
  });
  return (salonId) => all.filter((r) => !r.salonId || r.salonId === salonId);
}

/**
 * Every branch of the organization, with this person's place at each and what the signed-in person may change
 * there. Pass no userId for someone not created yet (the "Add staff" form).
 */
export async function getStaffBranches(userId?: string): Promise<ActionResult<StaffBranchRow[]>> {
  const authResult = await checkAuth("staff:view");
  if (!authResult) return { success: false, error: "Unauthorized" };

  try {
    const org = await loadOrg(authResult.salonId);
    if (!org) return { success: false, error: "Salon not found" };
    const ids = org.branches.map((b) => b.id);
    const memberships = userId
      ? await prisma.userSalon.findMany({
          where: { userId, salonId: { in: ids }, isActive: true, user: { isSuperAdmin: false } },
          select: { salonId: true, roleDefinitionId: true, isServiceProvider: true, roleDefinition: { select: { name: true, slug: true, isSystem: true } } },
        })
      : [];
    if (userId && memberships.length === 0) return { success: false, error: "User is not a member of your organization" };

    const isSelf = userId === authResult.userId;
    const [authorities, coOwner, rolesAt] = await Promise.all([
      branchAuthorities(authResult, org.rootId, ids),
      userId ? isCoOwner(userId, org.rootId) : Promise.resolve(false),
      rolesAtBranches(ids),
    ]);

    const rows = await Promise.all(
      org.branches.map(async (b): Promise<StaffBranchRow> => {
        const authority = authorities.get(b.id)!;
        const m = memberships.find((x) => x.salonId === b.id);
        const all = rolesAt(b.id);
        const roles: { id: string; name: string; slug: string }[] = [];
        for (const r of all) if (await mayAssignRole(authority, r.id)) roles.push({ id: r.id, name: r.name, slug: r.slug });
        let canEdit: boolean;
        if (isSelf) canEdit = m !== undefined && maySwitchOwnBookings(authority, m.roleDefinition);
        else if (m) canEdit = await mayManageMember(authority, m.roleDefinitionId, coOwner);
        else canEdit = roles.length > 0;
        return {
          salonId: b.id,
          name: b.name,
          isMain: b.parentSalonId === null,
          isCurrent: b.id === authResult.salonId,
          membership: m ? { roleId: m.roleDefinitionId, roleName: m.roleDefinition.name, isServiceProvider: m.isServiceProvider } : null,
          canEdit,
          bookingOnly: isSelf,
          roles,
        };
      })
    );
    return { success: true, data: rows };
  } catch (error) {
    console.error("Error fetching staff branches:", error);
    return { success: false, error: "Failed to load branches" };
  }
}

const idSchema = z.string().min(1);
const branchPlaceSchema = z.object({ userId: idSchema, salonId: idSchema, roleId: idSchema.optional(), isServiceProvider: z.boolean().optional() });

/**
 * Add someone to a branch of your organization, or change their role or "Takes bookings" there. When
 * changing, send only what changes: a field left out keeps its saved value, so a page loaded earlier can't
 * undo a change someone made since (a new place needs the role; bookings default to on).
 */
export async function saveStaffBranch(raw: {
  userId: string;
  salonId: string;
  roleId?: string;
  isServiceProvider?: boolean;
}): Promise<ActionResult<{ id: string }>> {
  const authResult = await checkAuth("staff:view");
  if (!authResult) return { success: false, error: "Unauthorized" };
  const parsedInput = branchPlaceSchema.safeParse(raw);
  if (!parsedInput.success) return { success: false, error: "Invalid request" };
  const asked = parsedInput.data;

  try {
    const org = await loadOrg(authResult.salonId);
    if (!org) return { success: false, error: "Salon not found" };
    const ids = org.branches.map((b) => b.id);
    const user = await prisma.user.findUnique({
      where: { id: asked.userId },
      select: { id: true, firstName: true, lastName: true, email: true, isSuperAdmin: true, isActive: true },
    });
    const inOrg = user && !user.isSuperAdmin
      ? await prisma.userSalon.findFirst({ where: { userId: asked.userId, salonId: { in: ids }, isActive: true, user: { isSuperAdmin: false } }, select: { id: true } })
      : null;
    if (!user || !inOrg) return { success: false, error: "User is not a member of your organization" };

    const existing = await prisma.userSalon.findUnique({
      where: { userId_salonId: { userId: asked.userId, salonId: asked.salonId } },
      select: { id: true, isActive: true, roleDefinitionId: true, isServiceProvider: true, roleDefinition: { select: { slug: true, isSystem: true } } },
    });
    const current = existing?.isActive ? existing : null;
    const roleId = asked.roleId ?? current?.roleDefinitionId;
    if (!roleId) return { success: false, error: "Pick a role." };
    const input = { ...asked, roleId, isServiceProvider: asked.isServiceProvider ?? current?.isServiceProvider ?? true };
    const refusal = await branchPlaceRefusal(authResult, org, { userId: input.userId, current }, { ...input, currentBookable: current?.isServiceProvider });
    if (refusal) return { success: false, error: refusal };
    if (!current && !user.isActive) return { success: false, error: "Reactivate their account before adding them to another branch." };

    const data = { roleDefinitionId: input.roleId, isServiceProvider: input.isServiceProvider, isActive: true };
    // Under the same per-person lock as removing, and only if their place is as we read it: a removal made
    // meanwhile must not be undone by this save
    const saved = await prisma.$transaction(async (tx): Promise<{ id: string } | null> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"staff-branches"}), hashtext(${input.userId}))`;
      const now = await tx.userSalon.findUnique({ where: { userId_salonId: { userId: input.userId, salonId: input.salonId } }, select: { id: true, isActive: true, roleDefinitionId: true, isServiceProvider: true } });
      const was = (r: typeof now): string => (r?.isActive ? `${r.roleDefinitionId}|${r.isServiceProvider}` : "none");
      if (was(now) !== was(current)) return null;
      return now // a row may exist even when no place does (removed earlier, maybe meanwhile): reuse it
        ? tx.userSalon.update({ where: { id: now.id }, data, select: { id: true } })
        : tx.userSalon.create({ data: { userId: input.userId, salonId: input.salonId, ...data }, select: { id: true } });
    });
    if (!saved) return { success: false, error: "Their role or bookings setting changed in the meantime. Refresh the page and try again." };

    const branchName = org.branches.find((b) => b.id === input.salonId)!.name;
    await logAudit({
      action: current ? "STAFF_BRANCH_UPDATED" : "STAFF_ASSIGNED_TO_BRANCH",
      entityType: "UserSalon",
      entityId: saved.id,
      userId: authResult.userId,
      userRole: authResult.role,
      salonId: input.salonId,
      details: {
        staffEmail: user.email,
        staffName: `${user.firstName} ${user.lastName}`,
        targetBranch: branchName,
        roleDefinitionId: input.roleId,
        isServiceProvider: input.isServiceProvider,
        ...(current && { previousRoleDefinitionId: current.roleDefinitionId, previousIsServiceProvider: current.isServiceProvider }),
      },
    });

    revalidatePath("/dashboard/branches");
    revalidatePath("/dashboard/staff");
    revalidatePath(`/dashboard/staff/${input.userId}`);
    return { success: true, data: saved };
  } catch (error) {
    console.error("Error saving staff branch:", error);
    return { success: false, error: "Failed to save their branch" };
  }
}

/** Someone already in your organization who looks like the person being added (same email, or same phone). */
export interface ExistingPerson {
  id: string;
  name: string;
  firstName: string;
  /** Which detail matched. Either means they already have an account: an email or phone belongs to one person. */
  matchedBy: "email" | "phone";
  /** The branches they work at, by name. */
  branches: string[];
  /** The same branches, by id: "Add" skips the ones they already work at. */
  branchIds: string[];
  worksHere: boolean;
  isActive: boolean;
  /** The branch you're using, to add them to. */
  here: { id: string; name: string };
}

/**
 * "Add Staff" asks this while you type: is this person already in your organization (same email, or same phone
 * number)? Then they're added to this branch instead; a second account isn't allowed. Only your organization is
 * searched.
 */
export async function findExistingStaff(raw: { email?: string; phone?: string }): Promise<ActionResult<ExistingPerson | null>> {
  const authResult = await checkAuth("staff:create");
  if (!authResult) return { success: false, error: "Unauthorized" };
  const parsed = z.object({ email: z.string().max(255).optional(), phone: z.string().max(40).optional() }).safeParse(raw);
  if (!parsed.success) return { success: false, error: "Invalid request" };
  const email = parsed.data.email?.trim().toLowerCase() || null;
  const phone = phoneKey(parsed.data.phone);
  if (!email && !phone) return { success: true, data: null };

  try {
    const org = await loadOrg(authResult.salonId);
    if (!org) return { success: false, error: "Salon not found" };
    const ids = org.branches.map((b) => b.id);
    const inOrg = { isSuperAdmin: false, userSalons: { some: { salonId: { in: ids }, isActive: true } } };
    let matchedBy: ExistingPerson["matchedBy"] = "email";
    let found = email ? await prisma.user.findFirst({ where: { ...inOrg, email: { equals: email, mode: "insensitive" } }, select: { id: true } }) : null;
    if (!found && phone) {
      found = await orgUserWithPhone(ids, phone);
      matchedBy = "phone";
    }
    if (!found) return { success: true, data: null };
    const person = await prisma.user.findUniqueOrThrow({
      where: { id: found.id },
      select: { id: true, firstName: true, lastName: true, isActive: true, userSalons: { where: { salonId: { in: ids }, isActive: true }, select: { salonId: true, salon: { select: { name: true } } } } },
    });
    const here = org.branches.find((b) => b.id === authResult.salonId)!;
    return {
      success: true,
      data: {
        id: person.id,
        name: `${person.firstName} ${person.lastName}`,
        firstName: person.firstName,
        matchedBy,
        branches: person.userSalons.map((m) => m.salon.name),
        branchIds: person.userSalons.map((m) => m.salonId),
        worksHere: person.userSalons.some((m) => m.salonId === authResult.salonId),
        isActive: person.isActive,
        here: { id: here.id, name: here.name },
      },
    };
  } catch (error) {
    console.error("Error looking for an existing person:", error);
    return { success: false, error: "Couldn't check for an existing account" };
  }
}

/** "Add Staff", for someone already in your organization: give them a place at a branch they don't work at yet. */
export async function assignStaffToBranch(
  userId: string,
  targetSalonId: string,
  roleDefinitionId: string,
  isServiceProvider = true
): Promise<ActionResult<{ id: string }>> {
  const authResult = await checkAuth("staff:view");
  if (!authResult) return { success: false, error: "Unauthorized" };
  if (![userId, targetSalonId, roleDefinitionId].every((v) => idSchema.safeParse(v).success) || typeof isServiceProvider !== "boolean") return { success: false, error: "Invalid request" };
  const already = await prisma.userSalon.findFirst({ where: { userId, salonId: targetSalonId, isActive: true, user: { isSuperAdmin: false } }, select: { id: true } });
  if (already) return { success: false, error: "This person already works there." };
  return saveStaffBranch({ userId, salonId: targetSalonId, roleId: roleDefinitionId, isServiceProvider });
}

/**
 * Remove a staff member from a branch, judged by the actor's role at that branch.
 * Ensures user has at least one other salon. If removing from their current salon, switches them.
 */
export async function removeStaffFromBranch(
  userId: string,
  salonId: string
): Promise<ActionResult> {
  const authResult = await checkAuth("staff:view");
  if (!authResult) {
    return { success: false, error: "Unauthorized" };
  }
  if (!idSchema.safeParse(userId).success || !idSchema.safeParse(salonId).success) return { success: false, error: "Invalid request" };

  try {
    const org = await loadOrg(authResult.salonId);
    if (!org) return { success: false, error: "Salon not found" };
    const targetSalon = org.branches.find((b) => b.id === salonId);
    if (!targetSalon) {
      return { success: false, error: "Target branch is not in your organization" };
    }
    if (userId === authResult.userId) {
      return { success: false, error: "You can't change your own branches or role. Ask the owner to change them for you." };
    }

    // Get user info
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, salonId: true, firstName: true, lastName: true, email: true },
    });

    if (!user) {
      return { success: false, error: "User not found" };
    }

    // Find the UserSalon record
    const userSalon = await prisma.userSalon.findUnique({
      where: { userId_salonId: { userId, salonId } },
    });

    if (!userSalon || !userSalon.isActive) {
      return { success: false, error: "This person doesn't work there." };
    }

    // The actor must outrank them at that branch, by the actor's own role there
    const authority = (await branchAuthorities(authResult, org.rootId, [salonId])).get(salonId)!;
    if (!(await mayManageMember(authority, userSalon.roleDefinitionId, await isCoOwner(userId, org.rootId)))) {
      return { success: false, error: `You can only make this change for someone with a lower role than yours at ${targetSalon.name}.` };
    }

    const ONLY_SALON = "Cannot remove user from their only salon. They must belong to at least one salon.";
    const refusal = await prisma.$transaction(async (tx): Promise<string | null> => {
      // One branch change for this person at a time, so two removals can't each count the other's branch
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"staff-branches"}), hashtext(${userId}))`;
      // Ensure user has at least one other active salon, counted under the lock
      const otherSalons = await tx.userSalon.findMany({
        where: {
          userId,
          isActive: true,
          salonId: { not: salonId },
          salon: { isActive: true },
        },
        select: { salonId: true },
        orderBy: { createdAt: "asc" }, // the same branch sign-in would fall back to
        take: 1,
      });
      if (otherSalons.length === 0) return ONLY_SALON;
      // Bookings already made with them there would be left with nobody to see them through
      const upcoming = await tx.appointment.count({ where: upcomingBookingsWhere(userId, salonId, new Date()) });
      if (upcoming > 0) {
        return `${user.firstName} still has ${upcoming} upcoming ${upcoming === 1 ? "booking" : "bookings"} at ${targetSalon.name}. Please reassign ${upcoming === 1 ? "the booking" : "these bookings"} to another staff member before removing ${user.firstName} from ${targetSalon.name}.`;
      }

      // Deactivate the UserSalon record
      await tx.userSalon.update({
        where: { id: userSalon.id },
        data: { isActive: false },
      });
      // And their shifts there: shift clashes are checked at every branch, so a leftover one would block shifts
      // at their other branches, with nobody here able to see it. Under their shift lock, so a shift save running
      // now either finishes first (and is cleared here) or waits and then finds them gone
      await lockStaffSchedule(tx, userId);
      await tx.schedule.deleteMany({ where: { staffId: userId, salonId } });

      // If user's current salon is the one being removed, switch them
      if (user.salonId === salonId) {
        await tx.user.update({
          where: { id: userId },
          data: { salonId: otherSalons[0].salonId },
        });
      }
      return null;
    });
    if (refusal) return { success: false, error: refusal };

    await logAudit({
      action: "STAFF_REMOVED_FROM_BRANCH",
      entityType: "UserSalon",
      entityId: userSalon.id,
      userId: authResult.userId,
      userRole: authResult.role,
      salonId,
      details: {
        staffEmail: user.email,
        staffName: `${user.firstName} ${user.lastName}`,
        removedFromBranch: targetSalon.name,
      },
    });

    revalidatePath("/dashboard/branches");
    revalidatePath("/dashboard/staff");
    revalidatePath(`/dashboard/staff/${userId}`);
    return { success: true, data: undefined };
  } catch (error) {
    console.error("Error removing staff from branch:", error);
    return { success: false, error: "Failed to remove staff from branch" };
  }
}

"use server";

import { revalidatePath } from "next/cache";
import { Prisma, type ShiftType } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { auditActor } from "@/lib/effective-actor";
import { canManageRole, hasPermission } from "@/lib/permissions";
import { accountChangeRefusal, accountRefusalWhileHeld, changesSharedDetails, isOrgOwnerOver } from "@/lib/user-account-guard";
import { everyBranchRefusal, lockOrgPeople, orgUserWithPhone, phoneTaken } from "@/lib/staff-identity";
import { branchPlaceRefusal, loadOrg, lockStaffPlaces, ownBookingsSwitchable } from "@/lib/branch-authority";
import { checkAuth, checkAuthBasic } from "@/lib/auth-helpers";
import { SYSTEM_ROLES } from "@/lib/roles";
import { isSuperAdminEmail } from "@/lib/super-admin";
import {
  userSchema,
  userUpdateSchema,
  passwordChangeSchema,
  UserFormData,
  UserUpdateData,
  PasswordChangeData,
} from "@/lib/validations/user";
import bcrypt from "bcryptjs";
import { ActionResult } from "@/lib/types";
import { logAudit } from "./audit";
import { isModuleEnabled } from "./modules";
import { seesAppointmentsAt } from "@/lib/appointment-visibility";

type AuditPlace = { salonId: string; doneFrom: string | null };
/** Where such a change is logged, looked up before it's made: if this fails, nothing is changed (so no change goes unlogged). */
async function auditPlace(a: { salonId: string }): Promise<AuditPlace | null> {
  try {
    const at = await prisma.salon.findUnique({ where: { id: a.salonId }, select: { name: true, parentSalonId: true } });
    return { salonId: at?.parentSalonId ?? a.salonId, doneFrom: at?.parentSalonId ? at.name : null };
  } catch (e) {
    console.error("Couldn't look up where to log an account change:", e);
    return null;
  }
}
const NOT_SAVED = "Couldn't save the change. Please try again.";
/**
 * An account-wide change (password, active or not, deletion) is the organization's: logged at its main salon, by
 * whoever made it. Made from another branch, the entry says which (`doneFrom`); with none, it was made at the main
 * salon (a salon without branches only has that one).
 */
function accountAudit(a: { userId: string; role: string; salonId: string }, at: AuditPlace, details: Record<string, string | null>): { userId: string; userRole: string; salonId: string; details: Record<string, string | null> } {
  return { ...auditActor(a), salonId: at.salonId, details: at.doneFrom ? { ...details, doneFrom: at.doneFrom } : details };
}

const KEEP_HISTORY = "This user has appointments, sales or other records. Please deactivate the account instead of deleting.";

/**
 * Why you can't make a change that affects this person at every branch (deactivate, delete, their login details,
 * time off), or null if you can: you must be above them at every branch they work at, and it's never for yourself
 * unless you're the org owner. Asked before showing such a box, so it explains up front, not after you fill it in.
 */
export async function getEveryBranchRefusal(id: string): Promise<ActionResult<string | null>> {
  const authResult = await checkAuth("staff:view");
  if (!authResult) return { success: false, error: "You don't have permission to do this." };
  if (typeof id !== "string" || id.length === 0) return { success: false, error: "Invalid request" };
  try {
    const target = await prisma.user.findFirst({ where: { id, isSuperAdmin: false, userSalons: { some: { salonId: authResult.salonId, isActive: true } } }, select: { id: true, firstName: true } });
    if (!target) return { success: false, error: "Staff member not found" };
    return { success: true, data: await everyBranchRefusal(authResult, target) };
  } catch (error) {
    console.error("Error checking who may change this person:", error);
    return { success: false, error: "Couldn't check who may make this change" };
  }
}

export type UserDetail = {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string | null;
  role: string;
  roleLabel: string;
  roleColor: string;
  roleDefinitionId: string | null;
  roleIsSystem: boolean;
  isActive: boolean;
  isServiceProvider: boolean;
  createdAt: Date;
  updatedAt: Date;
  appointments: {
    id: string;
    startTime: Date;
    endTime: Date;
    status: string;
    client: {
      firstName: string;
      lastName: string | null;
      isWalkIn: boolean;
    };
    services: {
      service: { name: string };
    }[];
  }[];
  schedules: {
    id: string;
    dayOfWeek: number;
    startTime: string;
    endTime: string;
    isAvailable: boolean;
    shiftType: ShiftType;
  }[];
  _count: {
    appointments: number;
    sales: number;
  };
};

export async function getUserById(id: string): Promise<ActionResult<UserDetail>> {
  const authResult = await checkAuth("staff:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
        schedules: {
          where: { salonId: authResult.salonId },
          orderBy: { dayOfWeek: "asc" },
          select: {
            id: true,
            dayOfWeek: true,
            startTime: true,
            endTime: true,
            isAvailable: true, shiftType: true,
          },
        },
        _count: {
          select: {
            sales: { where: { salonId: authResult.salonId } },
          },
        },
      },
    });

    if (!user) {
      return { success: false, error: "User not found" };
    }

    // Verify membership via UserSalon, not the volatile User.salonId (which only
    // tracks the user's last-active salon — a branch member's may point elsewhere).
    // The membership also carries the user's role AT THIS SALON (role definitions
    // are per-salon), which is what we display/edit. Super admins are never editable as tenant staff.
    const membership = await prisma.userSalon.findFirst({
      where: { userId: id, salonId: authResult.salonId, isActive: true, user: { isSuperAdmin: false } }, // never the platform's super admin
      select: {
        roleDefinitionId: true,
        isServiceProvider: true, // can be booked at THIS branch
        roleDefinition: { select: { slug: true, name: true, color: true, isSystem: true } },
      },
    });
    if (!membership) {
      return { success: false, error: "User is not a member of this salon" };
    }

    // Staff history spans EVERY service this user performs, not only appointments where they
    // are the primary provider — query through the per-service relation so secondary services
    // still count toward their recent list and total.
    const staffAppointmentWhere = { salonId: authResult.salonId, services: { some: { staffId: id } } };
    const [recentAppointments, appointmentCount] = await Promise.all([ // which clients and when: only for someone who may see appointments
      seesAppointmentsAt(authResult.salonId, authResult.roleId, authResult.isSuperAdmin, authResult.userId).then((sees) => !sees ? [] : prisma.appointment.findMany({
        where: staffAppointmentWhere,
        orderBy: { startTime: "desc" },
        take: 10,
        select: {
          id: true,
          startTime: true,
          endTime: true,
          status: true,
          client: { select: { firstName: true, lastName: true, isWalkIn: true } },
          services: {
            orderBy: { order: "asc" },
            select: { service: { select: { name: true } } },
          },
        },
      })),
      prisma.appointment.count({ where: staffAppointmentWhere }),
    ]);

    const result: UserDetail = {
      id: user.id,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      phone: user.phone,
      role: membership.roleDefinition?.slug ?? "",
      roleLabel: membership.roleDefinition?.name ?? "",
      roleColor: membership.roleDefinition?.color ?? "#6B7280",
      roleDefinitionId: membership.roleDefinitionId,
      roleIsSystem: membership.roleDefinition.isSystem,
      isActive: user.isActive,
      isServiceProvider: membership.isServiceProvider,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      appointments: recentAppointments,
      schedules: user.schedules,
      _count: { appointments: appointmentCount, sales: user._count.sales },
    };

    return { success: true, data: result };
  } catch (error) {
    console.error("Error fetching user:", error);
    return { success: false, error: "Failed to fetch user" };
  }
}

export async function createUser(data: UserFormData): Promise<ActionResult<{ id: string }>> {
  const authResult = await checkAuth("staff:create");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  // Validate input
  const validationResult = userSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { confirmPassword, role: roleDefinitionId, isServiceProvider, otherBranches = [], ...userData } = validationResult.data;

  // Check if the user can manage the target role
  if (!(await canManageRole(authResult.roleId, roleDefinitionId, authResult.isSuperAdmin, authResult.salonId))) {
    return { success: false, error: "You cannot create a user with this role" };
  }
  // Other branches they start at, each judged by the actor's own role at that branch
  const extra = otherBranches.filter((b, i) => b.salonId !== authResult.salonId && otherBranches.findIndex((x) => x.salonId === b.salonId) === i);
  const org = extra.length > 0 ? await loadOrg(authResult.salonId) : null;
  for (const b of extra) {
    const refusal = org ? await branchPlaceRefusal(authResult, org, { userId: null, current: null }, b) : "Salon not found";
    if (refusal) return { success: false, error: refusal };
  }

  // Resolve the organization seat limit up front. Enforcement happens INSIDE the
  // create transaction (guarded by a per-org advisory lock) so two concurrent
  // creates can't both pass the check and exceed the cap. Effective super admins
  // (Enter salon / platform) bypass the cap entirely.
  let seatLimit: number | null = null;
  const { getOrgRootSalonId, getOrganizationSalonIds } = await import("./branch");
  const orgRootId = await getOrgRootSalonId(authResult.salonId);
  const orgSalonIds = await getOrganizationSalonIds(authResult.salonId);
  if (!authResult.isSuperAdmin) {
    const root = await prisma.salon.findUnique({ where: { id: orgRootId }, select: { maxStaff: true } });
    seatLimit = root?.maxStaff ?? null;
  }

  // Check if email already exists
  const existingUser = await prisma.user.findUnique({
    where: { email: userData.email },
  });

  if (existingUser || isSuperAdminEmail(userData.email)) { // the platform's super-admin address is reserved
    return { success: false, error: "A user with this email already exists" };
  }

  // Hash password
  const hashedPassword = await bcrypt.hash(userData.password, 12);

  // Create user with salon and role, plus UserSalon junction record. The seat-cap
  // check runs inside the same transaction behind a per-org advisory lock so it
  // is atomic with the insert (no two concurrent creates can both pass).
  const SEAT_LIMIT_REACHED = "SEAT_LIMIT_REACHED";
  let user;
  let samePhone: { firstName: string; lastName: string } | null = null;
  try {
    user = await prisma.$transaction(async (tx) => {
      // One change to the organization's people at a time, held until this commits: the phone and staff-limit
      // checks below can't both pass for two saves at once
      await lockOrgPeople(tx, orgRootId);
      // A phone number belongs to one person: someone in the organization with it already has an account
      samePhone = await orgUserWithPhone(orgSalonIds, userData.phone, undefined, tx);
      if (samePhone) return null;
      if (seatLimit !== null) {
        const members = await tx.userSalon.findMany({
          where: {
            salonId: { in: orgSalonIds },
            isActive: true,
            user: { isActive: true, isSuperAdmin: false },
          },
          select: { userId: true },
          distinct: ["userId"],
        });
        if (members.length >= seatLimit) {
          throw new Error(SEAT_LIMIT_REACHED);
        }
      }

      const newUser = await tx.user.create({
        data: {
          firstName: userData.firstName,
          lastName: userData.lastName,
          email: userData.email,
          password: hashedPassword,
          phone: userData.phone || null,
          salonId: authResult.salonId,
        },
      });

      await tx.userSalon.createMany({
        data: [
          { userId: newUser.id, salonId: authResult.salonId, roleDefinitionId, isServiceProvider: isServiceProvider ?? false },
          ...extra.map((b) => ({ userId: newUser.id, salonId: b.salonId, roleDefinitionId: b.roleId, isServiceProvider: b.isServiceProvider })),
        ],
      });

      return newUser;
    });
    if (!user) return { success: false, error: phoneTaken(samePhone!) };
  } catch (error) {
    if (error instanceof Error && error.message === SEAT_LIMIT_REACHED) {
      return {
        success: false,
        error: `This salon has reached its staff limit (${seatLimit}). Increase the limit in admin to add more staff.`,
      };
    }
    throw error;
  }

  await logAudit({
    action: "USER_CREATED",
    entityType: "User",
    entityId: user.id,
    ...auditActor(authResult),
    details: { email: userData.email, roleDefinitionId, firstName: userData.firstName, lastName: userData.lastName, ...(extra.length > 0 && { otherBranches: extra.map((b) => b.salonId) }) },
  });

  revalidatePath("/dashboard/staff");

  return { success: true, data: { id: user.id } };
}

export async function updateUser(data: UserUpdateData): Promise<ActionResult<{ id: string }>> {
  const authResult = await checkAuthBasic();
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }
  if (!authResult.isSuperAdmin && !(await isModuleEnabled(authResult.salonId, "staff"))) {
    return { success: false, error: "Staff is not enabled for this salon." };
  }

  // Validate input
  const validationResult = userUpdateSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { id, role: newRoleDefId, ...updateData } = validationResult.data;

  const isSelfEdit = id === authResult.userId;

  // Self-edit: anyone can update their own profile (name, phone, email)
  // Editing others: requires staff:update permission + hierarchy check
  if (!isSelfEdit) {
    const hasUpdatePerm = await hasPermission(authResult.roleId || null, "staff:update", authResult.isSuperAdmin, authResult.salonId, authResult.userId);
    if (!hasUpdatePerm) {
      return { success: false, error: "You don't have permission to do this." };
    }
  }

  // Get current user data
  const existingUser = await prisma.user.findUnique({
    where: { id },
  });

  if (!existingUser) {
    return { success: false, error: "User not found" };
  }

  // Verify membership via UserSalon, not the volatile User.salonId (a branch
  // member's may point at a different salon). The membership also carries the
  // user's role AT THIS SALON — role definitions are per-salon, so we must use
  // this for the hierarchy check.
  const membership = await prisma.userSalon.findFirst({
    where: { userId: id, salonId: authResult.salonId, isActive: true, user: { isSuperAdmin: false } }, // never the platform's super admin
    select: { roleDefinitionId: true, isServiceProvider: true, roleDefinition: { select: { slug: true, isSystem: true } } },
  });
  if (!membership) {
    return { success: false, error: "User is not a member of this salon" };
  }
  // "Can take bookings" is per branch: this edit changes it at this branch only
  const bookableChanges = updateData.isServiceProvider !== undefined && updateData.isServiceProvider !== membership.isServiceProvider;

  const existingRoleDefId = membership.roleDefinitionId;
  const targetIsOwner = membership.roleDefinition?.slug === SYSTEM_ROLES.OWNER;

  if (isSelfEdit) {
    // Self-edit: you can't change your own role. Roles are now compared by id on
    // both sides (the form submits your unchanged role id), so this only triggers
    // on a genuine tamper attempt — normal self-edits (e.g. toggling Service
    // Provider) pass cleanly.
    if (newRoleDefId && newRoleDefId !== existingRoleDefId) {
      return { success: false, error: "You can't change your own role — ask your owner or an admin to change it for you." };
    }
    // Nor switch your own account off (or on): the same rule as the Deactivate button
    if (updateData.isActive !== undefined && updateData.isActive !== existingUser.isActive) {
      return { success: false, error: "You cannot deactivate your own account" };
    }

    // Self-edit: only an Owner here (or the organization's owner) may switch their own bookings
    if (bookableChanges) {
      if (!(await ownBookingsSwitchable(authResult, authResult.salonId, membership.roleDefinition))) {
        return { success: false, error: "You can't change whether you take bookings. Ask the owner to change it for you." };
      }
    }
  } else {
    // Editing others: check hierarchy
    if (!(await canManageRole(authResult.roleId, existingRoleDefId, authResult.isSuperAdmin, authResult.salonId)) && !(await isOrgOwnerOver(authResult.userId, id, authResult.salonId))) {
      return {
        success: false,
        error: targetIsOwner
          ? "The owner's profile can only be edited by the owner."
          : "You can only make this change for someone with a lower role than yours.",
      };
    }
    // A role-only change here stays with this branch's check above; shared details need every branch's.
    if (changesSharedDetails(existingUser, updateData)) {
      const refusal = await accountChangeRefusal(authResult, existingUser);
      if (refusal) return { success: false, error: refusal };
    }

    // If changing role, check if can assign new role
    if (newRoleDefId && newRoleDefId !== existingRoleDefId) {
      if (!(await canManageRole(authResult.roleId, newRoleDefId, authResult.isSuperAdmin, authResult.salonId))) {
        return { success: false, error: "You can only give someone a role lower than yours." };
      }
    }
  }

  // Check if email is being changed and if it's already taken
  if (updateData.email !== undefined && updateData.email !== existingUser.email) {
    const emailExists = await prisma.user.findUnique({
      where: { email: updateData.email },
    });
    if (emailExists || isSuperAdminEmail(updateData.email)) { // the platform's super-admin address is reserved
      return { success: false, error: "A user with this email already exists" };
    }
  }

  // A phone number belongs to one person in the organization: checked inside the save, one at a time
  const phoneChanges = updateData.phone !== undefined && (updateData.phone || null) !== existingUser.phone;
  const { getOrgRootSalonId, getOrganizationSalonIds } = await import("./branch");
  const [orgRootId, orgSalonIds] = phoneChanges ? await Promise.all([getOrgRootSalonId(authResult.salonId), getOrganizationSalonIds(authResult.salonId)]) : ["", []];

  // Update the person, and their role at this salon if it changed
  const roleChanges = !isSelfEdit && Boolean(newRoleDefId) && newRoleDefId !== existingRoleDefId;
  const outcome = await prisma.$transaction(async (tx) => {
    if (phoneChanges) {
      await lockOrgPeople(tx, orgRootId);
      const taken = await orgUserWithPhone(orgSalonIds, updateData.phone, id, tx);
      if (taken) return taken;
    }
    // Shared details: decided again while both people's places are held (a role given meanwhile elsewhere counts)
    const refused = !isSelfEdit && changesSharedDetails(existingUser, updateData) ? await accountRefusalWhileHeld(tx, authResult, existingUser) : null; // your own: always yours
    if (refused) return { refused };
    // Their place here changes one save at a time with the Branches editor's, and only if their role is still the one
    // the checks above judged (a change made meanwhile is never undone by this one)
    if (roleChanges || bookableChanges) {
      await lockStaffPlaces(tx, id);
      const now = await tx.userSalon.findFirst({ where: { userId: id, salonId: authResult.salonId, isActive: true }, select: { roleDefinitionId: true } });
      if (!now) return "removed" as const;
      if (now.roleDefinitionId !== existingRoleDefId) return "changed" as const;
    }
    await tx.user.update({
      where: { id }, // membership checked above (User.salonId goes stale for branch members)
      data: {
        // Only what was sent AND differs from now: a detail left out, or sent as it already is, isn't written at all.
        // (The profile's editors send only what the person changed in the form, so others' edits aren't undone.)
        ...(updateData.firstName !== undefined && updateData.firstName !== existingUser.firstName && { firstName: updateData.firstName }),
        ...(updateData.lastName !== undefined && updateData.lastName !== existingUser.lastName && { lastName: updateData.lastName }),
        ...(updateData.email !== undefined && updateData.email !== existingUser.email && { email: updateData.email }),
        ...(phoneChanges && { phone: updateData.phone || null }),
        ...(updateData.isActive !== undefined && updateData.isActive !== existingUser.isActive && { isActive: updateData.isActive }),
      },
    });

    // Their role and "Takes bookings" here live only on this membership
    if (roleChanges || bookableChanges) {
      await tx.userSalon.update({
        where: { userId_salonId: { userId: id, salonId: authResult.salonId } },
        data: { ...(roleChanges && { roleDefinitionId: newRoleDefId }), ...(bookableChanges && { isServiceProvider: updateData.isServiceProvider }) },
      });
    }
    return null;
  });
  if (outcome === "removed") return { success: false, error: "They no longer work at this branch. Refresh the page and try again." };
  if (outcome === "changed") return { success: false, error: "Their role changed in the meantime. Refresh the page and try again." };
  if (outcome && "refused" in outcome) return { success: false, error: outcome.refused };
  if (outcome) return { success: false, error: phoneTaken(outcome) }; // someone else has that phone number

  const changes: Record<string, { from: string; to: string }> = {};
  if (updateData.email !== undefined && updateData.email !== existingUser.email) changes.email = { from: existingUser.email, to: updateData.email };
  if (newRoleDefId && newRoleDefId !== existingRoleDefId) changes.roleDefinitionId = { from: existingRoleDefId, to: newRoleDefId };
  if (updateData.firstName !== undefined && updateData.firstName !== existingUser.firstName) changes.firstName = { from: existingUser.firstName, to: updateData.firstName };
  if (updateData.lastName !== undefined && updateData.lastName !== existingUser.lastName) changes.lastName = { from: existingUser.lastName, to: updateData.lastName };
  if (phoneChanges) changes.phone = { from: existingUser.phone ?? "", to: updateData.phone || "" };
  if (updateData.isActive !== undefined && updateData.isActive !== existingUser.isActive) changes.isActive = { from: String(existingUser.isActive), to: String(updateData.isActive) };

  // Logged only when something changed
  if (Object.keys(changes).length > 0 || bookableChanges) {
    await logAudit({ action: "USER_UPDATED", entityType: "User", entityId: id, ...auditActor(authResult), details: { ...changes, ...(bookableChanges && { isServiceProvider: { from: String(!updateData.isServiceProvider), to: String(updateData.isServiceProvider) } }) } });
  }

  revalidatePath("/dashboard/staff");
  revalidatePath(`/dashboard/staff/${id}`);

  return { success: true, data: { id } };
}

export async function changePassword(data: PasswordChangeData): Promise<ActionResult> {
  const authResult = await checkAuth("staff:update");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  // Validate input
  const validationResult = passwordChangeSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { userId, newPassword } = validationResult.data;

  // Get current user data
  const existingUser = await prisma.user.findUnique({
    where: { id: userId },
  });

  if (!existingUser) {
    return { success: false, error: "User not found" };
  }

  // Membership + role come from UserSalon at the current salon, not the stale User.salonId stamp.
  const membership = await prisma.userSalon.findFirst({ where: { userId, salonId: authResult.salonId, isActive: true, user: { isSuperAdmin: false } }, select: { roleDefinitionId: true } });
  if (!membership) return { success: false, error: "User is not a member of this salon" };

  // Check if the user can manage the target user (one password signs them in at every branch they work at)
  if (!(await canManageRole(authResult.roleId, membership.roleDefinitionId, authResult.isSuperAdmin, authResult.salonId)) && !(await isOrgOwnerOver(authResult.userId, userId, authResult.salonId))) {
    return { success: false, error: "You cannot modify this user's password" };
  }
  const refusal = await accountChangeRefusal(authResult, existingUser);
  if (refusal) return { success: false, error: refusal };

  const place = await auditPlace(authResult);
  if (!place) return { success: false, error: NOT_SAVED };

  // Hash new password
  const hashedPassword = await bcrypt.hash(newPassword, 12);

  // Saved only if still allowed while both people's places are held (a role given meanwhile at another branch counts)
  const refusedNow = await prisma.$transaction(async (tx) => {
    const refused = await accountRefusalWhileHeld(tx, authResult, existingUser);
    if (!refused) await tx.user.update({ where: { id: userId }, data: { password: hashedPassword } });
    return refused;
  });
  if (refusedNow) return { success: false, error: refusedNow };

  await logAudit({
    action: "PASSWORD_CHANGED",
    entityType: "User",
    entityId: userId,
    ...accountAudit(authResult, place, { targetUser: existingUser.email }),
  });

  return { success: true, data: undefined };
}

export async function toggleUserActive(id: string, want?: boolean): Promise<ActionResult<{ isActive: boolean }>> {
  const authResult = await checkAuth("staff:update");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }
  if (typeof id !== "string" || !id || (want !== undefined && typeof want !== "boolean")) return { success: false, error: "Invalid request" };

  // Get current user data
  const existingUser = await prisma.user.findUnique({
    where: { id },
  });

  if (!existingUser) {
    return { success: false, error: "User not found" };
  }

  // Membership + role come from UserSalon at the current salon (roles are
  // per-salon; User.salonId is the volatile last-active stamp).
  const membership = await prisma.userSalon.findFirst({
    where: { userId: id, salonId: authResult.salonId, isActive: true, user: { isSuperAdmin: false } }, // never the platform's super admin
    select: { roleDefinitionId: true },
  });
  if (!membership) {
    return { success: false, error: "User is not a member of this salon" };
  }

  const targetRoleDefId = membership.roleDefinitionId;

  // Prevent deactivating yourself — checked before the hierarchy check so the
  // user gets the accurate message (not the generic "role below your own").
  if (id === authResult.userId) {
    return { success: false, error: "You cannot deactivate your own account" };
  }

  // Check if the user can manage the target user
  if (!(await canManageRole(authResult.roleId, targetRoleDefId, authResult.isSuperAdmin, authResult.salonId)) && !(await isOrgOwnerOver(authResult.userId, id, authResult.salonId))) {
    return { success: false, error: "You can only make this change for someone with a lower role than yours." };
  }
  const refusal = await accountChangeRefusal(authResult, existingUser);
  if (refusal) return { success: false, error: refusal };

  // Set the state asked for (`want`), so a page loaded earlier can't flip it back; else toggle. Global, not per-salon.
  // Written only if it isn't so already, decided by the write itself: a change made meanwhile is neither undone by
  // a toggle nor reported as this one (nothing changed, so nothing is logged)
  const next = want ?? !existingUser.isActive;
  const place = await auditPlace(authResult);
  if (!place) return { success: false, error: NOT_SAVED };
  const saved = await prisma.$transaction(async (tx) => { // only if still allowed while both people's places are held
    const refused = await accountRefusalWhileHeld(tx, authResult, existingUser);
    return refused ? { refused, count: 0 } : { refused, count: (await tx.user.updateMany({ where: { id, isActive: !next }, data: { isActive: next } })).count };
  });
  if (saved.refused) return { success: false, error: saved.refused };
  if (saved.count === 0) return { success: true, data: { isActive: next } };

  await logAudit({
    action: next ? "USER_ACTIVATED" : "USER_DEACTIVATED",
    entityType: "User",
    entityId: id,
    ...accountAudit(authResult, place, { targetUser: existingUser.email, targetRoleDefId }),
  });

  revalidatePath("/dashboard/staff");
  revalidatePath(`/dashboard/staff/${id}`);

  return { success: true, data: { isActive: next } };
}

// Anything else sent (a role, an active flag) is dropped, not saved
const staffDetailsSchema = userUpdateSchema.pick({ id: true, firstName: true, lastName: true, email: true, phone: true });

/**
 * Saves only the details given (the profile's name editor sends the name, its contact card the email and phone),
 * so two edits saved at once each keep the other's change. Only these four: role, bookings and active status have
 * their own actions. Everything is checked as in updateUser.
 */
export async function updateStaffDetails(changes: { id: string; firstName?: string; lastName?: string; email?: string; phone?: string }): Promise<ActionResult<{ id: string }>> {
  const parsed = staffDetailsSchema.safeParse(changes);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
  return updateUser(parsed.data);
}

export async function deleteUser(id: string): Promise<ActionResult> {
  const authResult = await checkAuth("staff:delete");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  // Get current user data
  const existingUser = await prisma.user.findUnique({
    where: { id },
    include: {
      _count: {
        select: {
          // Involvement in appointments is now via per-service assignments (no appointment.staffId).
          // Every branch's: the delete below removes the account everywhere.
          appointmentServices: true,
          sales: true,
          recurringSeries: true,
        },
      },
    },
  });

  if (!existingUser) {
    return { success: false, error: "User not found" };
  }

  // Membership + role come from UserSalon at the current salon (roles are
  // per-salon; User.salonId is the volatile last-active stamp).
  const membership = await prisma.userSalon.findFirst({
    where: { userId: id, salonId: authResult.salonId, isActive: true, user: { isSuperAdmin: false } }, // never the platform's super admin
    select: { roleDefinitionId: true },
  });
  if (!membership) {
    return { success: false, error: "User is not a member of this salon" };
  }

  const targetRoleDefId = membership.roleDefinitionId;

  // Prevent deleting yourself — checked before the hierarchy check so the user
  // gets the accurate message (not the generic "role below your own").
  if (id === authResult.userId) {
    return { success: false, error: "You cannot delete your own account" };
  }

  // Check if the user can manage the target user
  if (!(await canManageRole(authResult.roleId, targetRoleDefId, authResult.isSuperAdmin, authResult.salonId)) && !(await isOrgOwnerOver(authResult.userId, id, authResult.salonId))) {
    return { success: false, error: "You can only make this change for someone with a lower role than yours." };
  }
  const refusal = await accountChangeRefusal(authResult, existingUser);
  if (refusal) return { success: false, error: refusal };

  // Check for existing data - recommend deactivation instead
  // A booking handed to someone else still remembers them (to give it back), so that counts as history too
  const handedOn = await prisma.appointment.count({ where: { pastStaffIds: { has: id } } });
  if (existingUser._count.appointmentServices > 0 || existingUser._count.sales > 0 || existingUser._count.recurringSeries > 0 || handedOn > 0) return { success: false, error: KEEP_HISTORY };

  const place = await auditPlace(authResult);
  if (!place) return { success: false, error: NOT_SAVED };

  // Delete the user (global): only if still allowed while both people's places are held (a role given meanwhile counts)
  try {
    const refused = await prisma.$transaction(async (tx) => {
      const why = await accountRefusalWhileHeld(tx, authResult, existingUser);
      if (!why) await tx.user.delete({ where: { id } });
      return why;
    });
    if (refused) return { success: false, error: refused };
  } catch (error) {
    // Other records (sale items, refunds, expenses, payroll) also keep the account; the database refuses.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") return { success: false, error: KEEP_HISTORY };
    throw error;
  }

  await logAudit({
    action: "USER_DELETED",
    entityType: "User",
    entityId: id,
    ...accountAudit(authResult, place, { email: existingUser.email, roleDefinitionId: targetRoleDefId, firstName: existingUser.firstName, lastName: existingUser.lastName }),
  });

  revalidatePath("/dashboard/staff");

  return { success: true, data: undefined };
}

// Get all active staff members (for dropdowns)
export async function getActiveStaff(branchFilter: "current" | "all" = "current"): Promise<ActionResult<{ id: string; firstName: string; lastName: string; role: string }[]>> {
  const authResult = await checkAuth("staff:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    let salonFilter: string | { in: string[] } = authResult.salonId;
    const canViewAllBranches = await hasPermission(authResult.roleId, "data:all-branches", authResult.isSuperAdmin, authResult.salonId, authResult.userId);
    if (branchFilter === "all" && canViewAllBranches) {
      const { getOrganizationSalonIds } = await import("./branch");
      const orgSalonIds = await getOrganizationSalonIds(authResult.salonId);
      salonFilter = { in: orgSalonIds };
    }

    const memberships = await prisma.userSalon.findMany({
      where: {
        salonId: salonFilter,
        isActive: true,
        user: { isActive: true, isSuperAdmin: false },
      },
      select: {
        roleDefinitionId: true,
        roleDefinition: { select: { name: true } },
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
      },
      orderBy: { user: { firstName: "asc" } },
    });

    const staff = Array.from(
      new Map(
        memberships.map((m) => [
          m.user.id,
          {
            id: m.user.id,
            firstName: m.user.firstName,
            lastName: m.user.lastName,
            role: m.roleDefinition.name,
          },
        ])
      ).values()
    );

    return { success: true, data: staff };
  } catch (error) {
    console.error("Error fetching staff:", error);
    return { success: false, error: "Failed to fetch staff" };
  }
}

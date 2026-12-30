import "server-only";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { canManageRole, hasPermission } from "@/lib/permissions";
import { SYSTEM_ROLES } from "@/lib/roles";

/**
 * What the actor may do about staff at ONE branch, judged by the actor's own role at that branch, never by
 * their role at the branch they're signed in to. Otherwise an owner of branch B could make someone an admin
 * of branch A, where they have no say.
 *
 * Someone manages staff at a branch when they work there and hold "staff:update" there. The organization's
 * owner (system Owner role at its main salon) manages staff at every branch of it, even one they were never
 * added to, but never a co-owner. A super admin manages everyone.
 */
export interface BranchAuthority {
  salonId: string;
  /** The role to compare against: the actor's role at this branch, or their Owner role as organization owner. */
  roleId: string | null;
  orgOwner: boolean;
  superAdmin: boolean;
  /** May manage staff here at all. */
  manages: boolean;
}

interface Actor {
  userId: string;
  isSuperAdmin: boolean;
}

/** The actor's authority at each of these branches (all of one organization, whose main salon is rootId). */
export async function branchAuthorities(actor: Actor, rootId: string, salonIds: readonly string[]): Promise<Map<string, BranchAuthority>> {
  const result = new Map<string, BranchAuthority>();
  if (actor.isSuperAdmin) {
    for (const salonId of salonIds) result.set(salonId, { salonId, roleId: null, orgOwner: false, superAdmin: true, manages: true });
    return result;
  }
  const memberships = await prisma.userSalon.findMany({
    where: { userId: actor.userId, salonId: { in: [rootId, ...salonIds] }, isActive: true },
    select: { salonId: true, roleDefinitionId: true, roleDefinition: { select: { slug: true, isSystem: true } } },
  });
  const atRoot = memberships.find((m) => m.salonId === rootId);
  const ownerRoleId = atRoot?.roleDefinition.isSystem && atRoot.roleDefinition.slug === SYSTEM_ROLES.OWNER ? atRoot.roleDefinitionId : null;
  for (const salonId of salonIds) {
    if (ownerRoleId) {
      result.set(salonId, { salonId, roleId: ownerRoleId, orgOwner: true, superAdmin: false, manages: true });
      continue;
    }
    const roleId = memberships.find((m) => m.salonId === salonId)?.roleDefinitionId ?? null;
    const manages = roleId !== null && (await hasPermission(roleId, "staff:update", false, salonId, actor.userId));
    result.set(salonId, { salonId, roleId, orgOwner: false, superAdmin: false, manages });
  }
  return result;
}

/** May they give someone this role at this branch? Only roles below their own there. */
export async function mayAssignRole(authority: BranchAuthority, roleId: string): Promise<boolean> {
  if (authority.superAdmin) return true;
  return authority.manages && (await canManageRole(authority.roleId, roleId, false, authority.salonId));
}

/**
 * May they change a person who already works at this branch with this role? They must outrank them there.
 * The organization's owner manages anyone but a co-owner of the main salon (targetIsCoOwner).
 */
export async function mayManageMember(authority: BranchAuthority, targetRoleId: string, targetIsCoOwner: boolean): Promise<boolean> {
  if (authority.superAdmin) return true;
  if (authority.orgOwner) return !targetIsCoOwner;
  return authority.manages && (await canManageRole(authority.roleId, targetRoleId, false, authority.salonId));
}

/** Does this person hold the system Owner role at the organization's main salon? */
export async function isCoOwner(userId: string, rootId: string): Promise<boolean> {
  const owner = await prisma.userSalon.findFirst({
    where: { userId, salonId: rootId, isActive: true, roleDefinition: { isSystem: true, slug: SYSTEM_ROLES.OWNER } },
    select: { id: true },
  });
  return owner !== null;
}

/**
 * One change to someone's branches at a time: adding them to a branch, removing them, changing their role there,
 * and anything decided by where they work (time off, new branches' owners) take this first, until their save ends.
 */
export async function lockStaffPlaces(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"staff-branches"}), hashtext(${userId}))`;
}

/** Where someone works and as what, as one comparable value: read before a decision, and again under lockStaffPlaces. */
export async function placesOf(db: Prisma.TransactionClient, userId: string): Promise<string> {
  const rows = await db.userSalon.findMany({ where: { userId, isActive: true }, select: { salonId: true, roleDefinitionId: true }, orderBy: { salonId: "asc" } });
  return rows.map((r) => `${r.salonId}:${r.roleDefinitionId}`).join(",");
}
export const PLACES_CHANGED = "Their branches or roles changed in the meantime. Refresh the page and try again.";

export interface Org {
  rootId: string;
  branches: { id: string; name: string; parentSalonId: string | null }[];
}

/** The signed-in person's organization: its main salon and every active branch of it, main salon first. */
export async function loadOrg(salonId: string): Promise<Org | null> {
  const current = await prisma.salon.findUnique({ where: { id: salonId }, select: { id: true, parentSalonId: true } });
  if (!current) return null;
  const rootId = current.parentSalonId || current.id;
  const branches = await prisma.salon.findMany({
    where: { OR: [{ id: rootId }, { parentSalonId: rootId }], isActive: true },
    select: { id: true, name: true, parentSalonId: true },
    orderBy: [{ parentSalonId: { sort: "asc", nulls: "first" } }, { name: "asc" }],
  });
  return { rootId, branches };
}

/** May you switch "Takes bookings" on your own row here? Only as an Owner there, or the organization's owner. */
export function maySwitchOwnBookings(authority: BranchAuthority, ownRole: { slug: string; isSystem: boolean } | undefined): boolean {
  return authority.superAdmin || authority.orgOwner || (ownRole?.isSystem === true && ownRole.slug === SYSTEM_ROLES.OWNER);
}

/** May the actor switch their OWN "Takes bookings" at this branch (their role there given)? */
export async function ownBookingsSwitchable(actor: Actor, salonId: string, ownRole: { slug: string; isSystem: boolean } | undefined): Promise<boolean> {
  if (actor.isSuperAdmin) return true;
  const salon = await prisma.salon.findUnique({ where: { id: salonId }, select: { id: true, parentSalonId: true } });
  if (!salon) return false;
  const authority = (await branchAuthorities(actor, salon.parentSalonId ?? salon.id, [salonId])).get(salonId)!;
  return maySwitchOwnBookings(authority, ownRole);
}

/**
 * Everyone at this branch whose "Takes bookings" the actor may switch, by the same rules as the
 * profile's Branches card: someone they outrank there (the organization's owner: anyone but a co-owner), or
 * themselves when they're an Owner. Asks about each distinct role once, so it stays cheap for a large branch.
 */
export async function bookingsSwitchableAt(actor: Actor, salonId: string): Promise<string[]> {
  const salon = await prisma.salon.findUnique({ where: { id: salonId }, select: { id: true, parentSalonId: true } });
  if (!salon) return [];
  const rootId = salon.parentSalonId ?? salon.id;
  const authority = (await branchAuthorities(actor, rootId, [salonId])).get(salonId)!;
  // Without a say over staff here, only their own row can remain (an Owner switches their own, even with "manage staff" taken away)
  const ownOnly = !authority.manages && !authority.orgOwner;
  // Active accounts only: for someone deactivated, ticking "Can take bookings here" wouldn't bring them back
  const members = await prisma.userSalon.findMany({
    where: { salonId, isActive: true, user: { isSuperAdmin: false, isActive: true }, ...(ownOnly && { userId: actor.userId }) },
    select: { userId: true, roleDefinitionId: true, roleDefinition: { select: { slug: true, isSystem: true } } },
  });
  const coOwners = new Set(
    (await prisma.userSalon.findMany({
      where: { salonId: rootId, isActive: true, roleDefinition: { isSystem: true, slug: SYSTEM_ROLES.OWNER } },
      select: { userId: true },
    })).map((m) => m.userId)
  );
  const byRole = new Map<string, boolean>();
  const result: string[] = [];
  for (const m of members) {
    let ok: boolean;
    if (m.userId === actor.userId) ok = maySwitchOwnBookings(authority, m.roleDefinition);
    else if (authority.superAdmin) ok = true;
    else if (authority.orgOwner) ok = !coOwners.has(m.userId);
    else {
      if (!byRole.has(m.roleDefinitionId)) byRole.set(m.roleDefinitionId, await mayManageMember(authority, m.roleDefinitionId, false));
      ok = byRole.get(m.roleDefinitionId)! && !coOwners.has(m.userId);
    }
    if (ok) result.push(m.userId);
  }
  return result;
}

/**
 * Checks for giving someone a place at a branch, or changing it, judged by the actor's own role at THAT
 * branch. Returns the refusal message, or null when allowed. Used by the profile's Branches section, the
 * "Add Staff" for someone already in the organization, and the "Add staff" form (for a person not created yet, with no current place).
 */
export async function branchPlaceRefusal(
  authResult: { userId: string; isSuperAdmin: boolean },
  org: Org,
  target: { userId: string | null; current: { roleDefinitionId: string; roleDefinition: { slug: string; isSystem: boolean } } | null },
  change: { salonId: string; roleId: string; isServiceProvider: boolean; currentBookable?: boolean }
): Promise<string | null> {
  const branch = org.branches.find((b) => b.id === change.salonId);
  if (!branch) return "That branch is not in your organization";
  const authority = (await branchAuthorities(authResult, org.rootId, [change.salonId])).get(change.salonId)!;
  const roleChanges = target.current?.roleDefinitionId !== change.roleId;

  if (target.userId !== null && target.userId === authResult.userId) {
    if (!target.current || roleChanges) return "You can't change your own branches or role. Ask the owner to change them for you.";
    if (change.isServiceProvider !== change.currentBookable && !maySwitchOwnBookings(authority, target.current.roleDefinition)) {
      return "You can't change whether you take bookings. Ask the owner to change it for you.";
    }
    return null;
  }
  const role = await prisma.roleDefinition.findFirst({
    where: { id: change.roleId, isActive: true, OR: [{ salonId: null }, { salonId: change.salonId }] },
    select: { id: true },
  });
  if (!role) return "Invalid role";
  if (target.current) {
    const coOwner = target.userId ? await isCoOwner(target.userId, org.rootId) : false;
    if (!(await mayManageMember(authority, target.current.roleDefinitionId, coOwner))) {
      return `You can only make this change for someone with a lower role than yours at ${branch.name}.`;
    }
  }
  if (roleChanges && !(await mayAssignRole(authority, change.roleId))) {
    return `You can only give someone a role lower than yours at ${branch.name}.`;
  }
  return null;
}

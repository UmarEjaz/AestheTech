import "server-only";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { canManageRole } from "@/lib/permissions";
import { SYSTEM_ROLES } from "@/lib/roles";
import { lockStaffPlaces } from "@/lib/branch-authority";

/**
 * May the actor change this person's ACCOUNT: password, profile, active flag, or delete it? Those are shared
 * by every branch the person works at, so the actor must outrank them at EACH of those branches, using the
 * actor's own role there. Otherwise an admin at one branch could take over someone who is only staff there
 * but an admin elsewhere.
 *
 * The organization's owner (system Owner role at its main salon) is never blocked by another branch here:
 * not one they were never added to (branches made before owners were added on creation), nor one where the person
 * is that branch's Owner. A co-owner of the main salon is the exception. The callers' own check at the branch
 * the actor is signed in to makes the same exception (isOrgOwnerOver, below). A branch where the actor has
 * no role, and isn't the organization's owner, blocks the change.
 *
 * A membership at a deactivated branch still counts, on purpose: reactivating the branch must not hand back
 * an account that someone below them there was allowed to change in the meantime.
 *
 * Returns null when allowed, otherwise the message to show: it names another branch that blocks it, or, when
 * only the actor's own branch does, says plainly that the person's role isn't below theirs.
 */
export async function accountChangeRefusal(
  actor: { userId: string; salonId: string; isSuperAdmin: boolean },
  target: { id: string; firstName: string },
  db?: Pick<Prisma.TransactionClient, "userSalon" | "roleDefinition"> // inside a save: read through it, under its locks
): Promise<string | null> {
  if (actor.isSuperAdmin) return null;
  const memberships = await (db ?? prisma).userSalon.findMany({
    where: { userId: { in: [actor.userId, target.id] }, isActive: true },
    select: {
      userId: true,
      salonId: true,
      roleDefinitionId: true,
      roleDefinition: { select: { slug: true, isSystem: true } },
      salon: { select: { name: true, parentSalonId: true } },
    },
  });
  type Membership = (typeof memberships)[number];
  // Main salons (parentSalonId null) the person owns, i.e. the organizations they are the owner of.
  const ownedOrgs = (userId: string): Set<string> =>
    new Set(
      memberships
        .filter((m) => m.userId === userId && m.salon.parentSalonId === null)
        .filter((m) => m.roleDefinition.isSystem && m.roleDefinition.slug === SYSTEM_ROLES.OWNER)
        .map((m) => m.salonId)
    );
  const actorOwns = ownedOrgs(actor.userId);
  const targetOwns = ownedOrgs(target.id);
  const roleAt = new Map(memberships.filter((m) => m.userId === actor.userId).map((m) => [m.salonId, m.roleDefinitionId]));
  const targetAt = memberships.filter((m) => m.userId === target.id);
  const allowedAt = async (m: Membership): Promise<boolean> => {
    const org = m.salon.parentSalonId ?? m.salonId;
    if (actorOwns.has(org)) return !targetOwns.has(org); // the owner manages everyone but a co-owner
    const actorRole = roleAt.get(m.salonId);
    return actorRole !== undefined && (await canManageRole(actorRole, m.roleDefinitionId, false, m.salonId, db));
  };
  const verdicts = await Promise.all(targetAt.map(allowedAt));
  const blocked = targetAt.filter((_, i) => !verdicts[i]);
  if (targetAt.length > 0 && blocked.length === 0) return null;
  // Name another branch when one blocks it: that's the reason the caller's own check here couldn't see.
  const elsewhere = blocked.find((m) => m.salonId !== actor.salonId);
  // Blocked only here, where the caller's check passed on a role that has since changed: say it plainly.
  if (blocked.length > 0 && !elsewhere) return "You can only make this change for someone with a lower role than yours.";
  const branch = elsewhere?.salon.name ?? "another branch";
  return `${target.firstName} also works at ${branch}, where you either don't have a role or your role isn't higher than ${target.firstName}'s. Only someone with a higher role than ${target.firstName} at every branch ${target.firstName} works at can make this change.`;
}

/**
 * Is the actor the owner of this salon's organization (system Owner role at its main salon), and the target
 * not a co-owner there? Such an owner manages everyone in the organization, including someone who is Owner
 * of a branch, where comparing roles alone (Owner against Owner) would tie and refuse. Never over a super
 * admin: they aren't one of the salon's people, even if an old record lists them at a branch.
 */
export async function isOrgOwnerOver(actorUserId: string, targetUserId: string, salonId: string): Promise<boolean> {
  const [salon, target] = await Promise.all([
    prisma.salon.findUnique({ where: { id: salonId }, select: { id: true, parentSalonId: true } }),
    prisma.user.findUnique({ where: { id: targetUserId }, select: { isSuperAdmin: true } }),
  ]);
  if (!salon || !target || target.isSuperAdmin) return false;
  const owners = await prisma.userSalon.findMany({
    where: {
      salonId: salon.parentSalonId ?? salon.id,
      userId: { in: [actorUserId, targetUserId] },
      isActive: true,
      roleDefinition: { isSystem: true, slug: SYSTEM_ROLES.OWNER },
    },
    select: { userId: true },
  });
  return owners.some((o) => o.userId === actorUserId) && !owners.some((o) => o.userId === targetUserId);
}

/**
 * May the actor manage this person's settings at the branch they're using (their permission overrides there)?
 * A co-owner (Owner of the main salon) is never managed by someone else, whatever role they hold at this branch:
 * that's decided first, before roles are compared. Otherwise: a higher role here, or the organization's owner.
 */
export async function mayManagePersonHere(
  actor: { userId: string; roleId: string | null; isSuperAdmin: boolean; salonId: string },
  targetUserId: string,
  targetRoleId: string
): Promise<boolean> {
  if (actor.isSuperAdmin) return true;
  if (targetUserId !== actor.userId) {
    const salon = await prisma.salon.findUnique({ where: { id: actor.salonId }, select: { id: true, parentSalonId: true } });
    const coOwner = salon
      ? await prisma.userSalon.findFirst({
          where: { userId: targetUserId, salonId: salon.parentSalonId ?? salon.id, isActive: true, roleDefinition: { isSystem: true, slug: SYSTEM_ROLES.OWNER } },
          select: { id: true },
        })
      : null;
    if (coOwner) return false;
  }
  return (await canManageRole(actor.roleId, targetRoleId, false, actor.salonId)) || (await isOrgOwnerOver(actor.userId, targetUserId, actor.salonId));
}

type SharedDetails = { firstName: string; lastName: string; email: string; phone: string | null; isActive: boolean };

/**
 * Does this edit change anything a person's account shares with every branch they work at: name, email,
 * phone, or active? Those need accountChangeRefusal. Their role and "Takes bookings" here belong to this
 * branch only, so changing those doesn't. A blank phone counts as no phone, and a flag the form didn't send
 * counts as unchanged.
 */
export function changesSharedDetails(
  current: SharedDetails,
  edit: { firstName?: string; lastName?: string; email?: string; phone?: string | null; isActive?: boolean }
): boolean {
  // A detail left out isn't being changed
  return (
    (edit.firstName !== undefined && edit.firstName !== current.firstName) ||
    (edit.lastName !== undefined && edit.lastName !== current.lastName) ||
    (edit.email !== undefined && edit.email !== current.email) ||
    (edit.phone !== undefined && (edit.phone || null) !== current.phone) ||
    (edit.isActive !== undefined && edit.isActive !== current.isActive)
  );
}

/**
 * For an account-wide write (password, details, active, delete), inside its save: holds where both people work (in a
 * fixed order, as elsewhere) and decides again there, so a role given meanwhile at another branch, one the actor
 * doesn't outrank, or a change to the actor's own role, is counted. Null when allowed, otherwise the message to show.
 */
export async function accountRefusalWhileHeld(tx: Prisma.TransactionClient, actor: { userId: string; salonId: string; isSuperAdmin: boolean }, target: { id: string; firstName: string }): Promise<string | null> {
  for (const u of actor.isSuperAdmin ? [target.id] : [...new Set([target.id, actor.userId])].sort()) await lockStaffPlaces(tx, u);
  return accountChangeRefusal(actor, target, tx);
}

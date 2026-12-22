import "server-only";
import { hasPermission } from "@/lib/permissions";
import { isModuleEnabled } from "@/lib/actions/modules";
import { branchAuthorities, loadOrg } from "@/lib/branch-authority";

/**
 * At which of the organization's branches may this person see the schedules (who works when)? Only with the Schedules
 * module switched on there, as on its page, and permission to see schedules there (an org owner has every permission).
 * A super admin in support mode sees them all.
 */
export async function schedulesVisibleAt(actor: { userId: string; salonId: string; isSuperAdmin: boolean }): Promise<(salonId: string) => boolean> {
  if (actor.isSuperAdmin) return (): boolean => true;
  const org = await loadOrg(actor.salonId);
  if (!org) return (): boolean => false;
  const ids = org.branches.map((b) => b.id);
  const authority = await branchAuthorities(actor, org.rootId, ids);
  const visible = new Set<string>();
  await Promise.all(ids.map(async (id) => {
    const there = authority.get(id);
    if (!there || (!there.orgOwner && there.roleId === null)) return; // no role there
    const [may, on] = await Promise.all([there.orgOwner || hasPermission(there.roleId, "schedules:view", false, id, actor.userId), isModuleEnabled(id, "schedules")]);
    if (may && on) visible.add(id);
  }));
  return (salonId: string): boolean => visible.has(salonId);
}

/** At which branch may this person see the schedules: the same answer, worked out only the first time it's asked (most checks never need it). */
export type SeesSchedulesAt = (salonId: string) => Promise<boolean>;
export function schedulesVisibleLater(actor: { userId: string; salonId: string; isSuperAdmin: boolean }): SeesSchedulesAt {
  let loaded: Promise<(salonId: string) => boolean> | undefined;
  // A failed check is logged once, and then counts as "can't see": what overlaps is still said, in the safe version
  return async (salonId: string): Promise<boolean> => (await (loaded ??= schedulesVisibleAt(actor).catch((e: unknown) => {
    console.error("Couldn't check where schedules may be seen:", e);
    return (): boolean => false;
  })))(salonId);
}

import type { saveStaffBranch } from "@/lib/actions/staff-transfer";

/** A place at a branch as saved (null: they don't work there): what the Branches card compares its drafts with. */
export type Saved = { roleId: string; isServiceProvider: boolean } | null;

/** Changes whenever what's saved changes. */
export const savedKey = (m: Saved): string => `${m === null}:${m?.roleId}:${m?.isServiceProvider}`;

/**
 * What to save at a branch: a new place (only ever added, never an edit of one added meanwhile), or only what changed
 * in an existing one (never bringing back a place removed meanwhile, nor undoing someone else's change to the other field).
 */
export function placeChange(userId: string, salonId: string, m: Saved, roleId: string, bookable: boolean): Parameters<typeof saveStaffBranch>[0] {
  if (m === null) return { userId, salonId, roleId, isServiceProvider: bookable, addOnly: true };
  return { userId, salonId, editOnly: true, ...(roleId !== m.roleId && { roleId }), ...(bookable !== m.isServiceProvider && { isServiceProvider: bookable }) };
}

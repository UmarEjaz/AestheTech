"use server";

import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { livePlacesOf } from "@/lib/live-session";
import { hasPermission, Permission } from "@/lib/permissions";
import { isModuleEnabled } from "@/lib/actions/modules";
import { moduleKeyForPermission } from "@/lib/modules";
import { getEffectiveActor } from "@/lib/effective-actor";
import type { Session } from "next-auth";

export interface AuthResult {
  userId: string;
  role: string;
  roleId: string;
  salonId: string;
  /**
   * Effective elevated access. True for a real super admin in PLATFORM ("Enter
   * salon") mode — bypasses permission checks. False when impersonating a tenant
   * user (AS_USER), so the caller behaves exactly like that user.
   */
  isSuperAdmin: boolean;
}

interface ResolvedActor {
  userId: string;
  role: string;
  roleId: string | null;
  salonId: string;
  bypass: boolean;
}

/**
 * Resolve the effective actor for the current request from the shared
 * `getEffectiveActor` source of truth, then apply the access guards specific to
 * server actions: deny (null) when the impersonation window has expired, there is
 * no active salon, or no role can be resolved.
 *  - PLATFORM ("Enter salon"): the super admin acts as themselves, unrestricted.
 *  - AS_USER ("Login as Owner/user"): behaves exactly as the borrowed tenant user.
 *  - No impersonation: ordinary tenant user (or an unimpersonated super admin, who has no salon and is denied).
 */
function resolveActor(u: Session["user"]): ResolvedActor | null {
  const a = getEffectiveActor(u);

  if (a.expired) return null; // expired support session → no access
  if (!a.salonId) return null; // must have an active salon
  if (!a.role) return null; // borrowed/own identity must resolve a role at this salon
  // Non-bypass (tenant) actors must have a concrete salon role id — only a
  // bypassing super admin (PLATFORM) is allowed through without one.
  if (!a.isSuperAdmin && !a.roleId) return null;

  return {
    userId: a.userId,
    role: a.role,
    roleId: a.roleId,
    salonId: a.salonId,
    bypass: a.isSuperAdmin,
  };
}

/**
 * Someone's role at a branch as it is now (null: they don't work there, the branch closed, or their account is
 * deactivated). The same read the session itself makes (shared while a page is drawn).
 */
async function liveRoleAt(userId: string, salonId: string): Promise<{ roleId: string; role: string } | null> {
  const place = (await livePlacesOf(prisma, userId)).find((p) => p.salonId === salonId);
  return place ? { roleId: place.roleDefinitionId, role: place.roleDefinition.slug } : null;
}

/**
 * The signed-in actor for this request, judged by their role at their branch as it is now, not as remembered at
 * sign-in: someone removed from the branch, deactivated or given another role meanwhile is judged by that straight
 * away. A bypassing super admin isn't a member there, so is taken as is.
 */
async function currentActor(): Promise<ResolvedActor | null> {
  const session = await auth();
  if (!session?.user) return null;
  const actor = resolveActor(session.user);
  if (!actor || actor.bypass) return actor;
  const live = await liveRoleAt(actor.userId, actor.salonId);
  return live ? { ...actor, ...live } : null;
}

/**
 * Shared auth check for all server actions.
 * Verifies the user is authenticated, has an active salon, and has the required permission.
 * Returns null if any check fails.
 */
export async function checkAuth(permission: Permission): Promise<AuthResult | null> {
  const actor = await currentActor();
  if (!actor) return null;

  // Module gating: if the permission belongs to a toggleable module that is
  // disabled for this salon, deny — UNLESS the caller has bypass (a real super
  // admin in "Enter salon"/PLATFORM mode), who sees everything for support.
  // "Login as Owner" (AS_USER) has bypass=false, so it respects module toggles.
  if (!actor.bypass) {
    const moduleKey = moduleKeyForPermission(permission);
    if (moduleKey && !(await isModuleEnabled(actor.salonId, moduleKey))) {
      return null;
    }
  }

  if (!(await hasPermission(actor.roleId, permission, actor.bypass, actor.salonId, actor.userId))) {
    return null;
  }

  return {
    userId: actor.userId,
    role: actor.role,
    roleId: actor.roleId ?? "",
    salonId: actor.salonId,
    isSuperAdmin: actor.bypass,
  };
}

/**
 * Only for moving between branches: who is signed in and the branch the session shows, without the per-action
 * membership check, so someone at a branch they no longer work at can still switch to one they do (the switch
 * checks the branch they pick). Never use it to allow anything else.
 */
export async function checkSignedIn(): Promise<AuthResult | null> {
  const session = await auth();
  const actor = session?.user ? resolveActor(session.user) : null;
  return actor && { userId: actor.userId, role: actor.role, roleId: actor.roleId ?? "", salonId: actor.salonId, isSuperAdmin: actor.bypass };
}

/**
 * Lightweight auth check that only verifies the user is authenticated
 * and has an active salon (no permission check).
 */
export async function checkAuthBasic(): Promise<AuthResult | null> {
  const actor = await currentActor();
  if (!actor) return null;

  return {
    userId: actor.userId,
    role: actor.role,
    roleId: actor.roleId ?? "",
    salonId: actor.salonId,
    isSuperAdmin: actor.bypass,
  };
}

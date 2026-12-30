import { cache } from "react";
import type { PrismaClient } from "@prisma/client";

/** Where the signed-in person works now, as the session shows it. */
export interface LivePlace {
  salonId: string | null;
  salonRole: string | null;
  salonRoleId: string | null;
  /** When the branch they were using is no longer theirs: its name, the one they've been moved to, and whether it closed. */
  moved: { from: string; to: string; closed: boolean } | null;
}

interface SessionToken {
  id: string;
  salonId: string | null;
  isPlatformAdmin: boolean;
  impersonation: { mode: "PLATFORM" | "AS_USER"; actingAsUserId: string | null } | null;
}

type Db = Pick<PrismaClient, "userSalon" | "salon">;
type Place = { salonId: string; roleDefinitionId: string; roleDefinition: { slug: string } };

/**
 * The branch and role the session should show, read fresh on every request so a promotion, a demotion or a
 * removal shows on the next page without signing in again. Someone removed from the branch they're using (or
 * whose branch closed) is moved to the first branch they still work at (the one signing in picks), or left with
 * none if there isn't one. Returns null when the session's own values stand (a super admin in "Enter salon", or
 * no branch in use).
 */
export async function livePlace(db: Db, t: SessionToken): Promise<LivePlace | null> {
  if (!t.salonId || t.impersonation?.mode === "PLATFORM") return null;
  if (t.impersonation?.mode === "AS_USER") {
    // Acting as someone: their role at this branch now, or none (every check then refuses), never moved
    const borrowed = t.impersonation.actingAsUserId ? await livePlacesOf(db, t.impersonation.actingAsUserId) : [];
    const here = borrowed.find((p) => p.salonId === t.salonId);
    return { salonId: t.salonId, salonRole: here?.roleDefinition.slug ?? null, salonRoleId: here?.roleDefinitionId ?? null, moved: null };
  }
  if (t.isPlatformAdmin) return null;
  const places = await livePlacesOf(db, t.id);
  const place = places.find((p) => p.salonId === t.salonId) ?? places[0];
  return { salonId: place?.salonId ?? null, salonRole: place?.roleDefinition.slug ?? null, salonRoleId: place?.roleDefinitionId ?? null, moved: place && place.salonId !== t.salonId ? await movedBetween(db, t.salonId, place.salonId) : null };
}

/**
 * For the session callback: puts where they work now on the session. Skipped in middleware (the edge runtime
 * can't reach the database; it only checks a branch is set). If it can't be read, the signed-in values stand:
 * every action checks again anyway.
 */
export async function withLivePlace<U extends object>(db: Db, user: U, t: SessionToken): Promise<void> {
  if (process.env.NEXT_RUNTIME === "edge") return;
  try {
    const live = await livePlace(db, t);
    if (live) Object.assign(user, live);
  } catch (error) {
    console.error("Couldn't refresh the session's branch and role:", error);
  }
}

/**
 * Their active places at active branches, oldest first, if their account is active. Read once per request
 * (React's cache), so a change made earlier in the same request isn't seen until the next one.
 */
export const livePlacesOf = cache(async (db: Db, userId: string): Promise<Place[]> =>
  db.userSalon.findMany({
    where: { userId, isActive: true, salon: { isActive: true }, user: { isActive: true } },
    select: { salonId: true, roleDefinitionId: true, roleDefinition: { select: { slug: true } } },
    orderBy: { createdAt: "asc" },
  })
);

const movedBetween = cache(async (db: Db, from: string, to: string): Promise<{ from: string; to: string; closed: boolean }> => {
  const rows = await db.salon.findMany({ where: { id: { in: [from, to] } }, select: { id: true, name: true, isActive: true } });
  const old = rows.find((r) => r.id === from);
  return { from: old?.name ?? "your old branch", to: rows.find((r) => r.id === to)?.name ?? "another branch", closed: old ? !old.isActive : false };
});

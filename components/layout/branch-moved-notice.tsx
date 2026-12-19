"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { getSession, useSession } from "next-auth/react";
import { toast } from "sonner";

type Moved = { from: string; to: string; closed: boolean };

/** What they're told once they've been moved off a branch that's no longer theirs. */
export function movedMessage(m: Moved): string {
  return `You've been moved to ${m.to} because ${m.closed ? `${m.from} is no longer open` : `you no longer work at ${m.from}`}. You can continue working as usual at ${m.to}.`;
}

/**
 * Someone removed from the branch they were using (or whose branch closed) is moved to one they still work at.
 * This tells them once, saves the new branch in their sign-in, and redraws the page for it (menu, permissions,
 * lists). Someone left with no branch at all is signed out, with the reason shown on the sign-in page.
 */
export function BranchMovedNotice(): null {
  const { data, status, update } = useSession();
  const router = useRouter();
  const moved = data?.user?.moved;
  const salonId = data?.user?.salonId;
  const noBranch = status === "authenticated" && !salonId && !data?.user?.isPlatformAdmin;
  const toldFor = useRef<string | null>(null);
  const saving = useRef(false);
  useEffect(() => {
    if (noBranch) {
      window.location.assign("/api/auth/no-branch");
      return;
    }
    if (!moved || !salonId) return;
    const key = `${moved.from}>${salonId}`;
    if (toldFor.current !== key) {
      toldFor.current = key;
      toast.info(movedMessage(moved), { id: "branch-moved", duration: 8_000 }); // a longer message
    }
    if (saving.current) return; // still saving; if it doesn't stick, the next session read still shows the move and it's tried again
    saving.current = true;
    void keep(salonId, update).catch(() => undefined).finally(() => { // offline: tried again on the next session read
      saving.current = false;
      router.refresh();
    });
  }, [moved, salonId, noBranch, update, router]);
  return null;
}

/**
 * Saves the new branch in their sign-in, checking it stuck: a session read already on its way when it was saved
 * can write the old one back, so it's saved again (a few times at most) until a fresh read no longer shows the move.
 * Only while that move is still the latest: once they've picked a branch themselves (the switcher), it stops.
 */
export async function keep(salonId: string, update: (data: { salonId: string }) => Promise<unknown>): Promise<void> {
  for (let tries = 0; tries < 3; tries++) {
    if (tries > 0) {
      const now = (await getSession())?.user;
      if (!now?.moved || now.salonId !== salonId) return; // it stuck, or a newer choice replaced it
    }
    await update({ salonId });
  }
}

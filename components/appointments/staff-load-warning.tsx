"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

/** Said once when the staff list couldn't be loaded: the bookings still show, and Try again loads the page again. */
export function StaffLoadWarning(): null {
  const router = useRouter();
  useEffect(() => {
    toast.warning("Couldn't load the staff list, so the Staff view shows only people with bookings.", {
      id: "staff-load-failed",
      duration: Infinity, // stays while the Staff view is partial; goes once the list loads
      // Stays open on Try again: if that fails too, it's still said
      action: { label: "Try again", onClick: (e) => { e.preventDefault(); router.refresh(); } },
    });
    return () => void toast.dismiss("staff-load-failed"); // loaded on a retry: no longer true
  }, [router]);
  return null;
}

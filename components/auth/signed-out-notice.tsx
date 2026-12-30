"use client";

import type { ReactElement } from "react";
import { useSearchParams } from "next/navigation";

/** On the sign-in page, after someone was signed out because they no longer work at any branch: says why. */
export function SignedOutNotice(): ReactElement | null {
  if (useSearchParams().get("reason") !== "no-branch") return null;
  return (
    <div role="status" className="text-sm text-center bg-muted py-2 px-3 rounded-md">
      You&apos;ve been signed out because you no longer work at any branch. If this seems wrong, ask your salon manager.
    </div>
  );
}

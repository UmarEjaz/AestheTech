import type { ReactElement } from "react";
import { AlertTriangle } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { ShiftOverlapList, overlapCount, type ShiftOverlaps } from "./shift-overlap-list";

/**
 * At the top of the Schedules page: the shifts here that overlap shifts at another branch (after a timezone
 * change here or there), worked out each time the page loads, so it shrinks as they're fixed and goes when none are left.
 */
export function ShiftOverlapsBox({ found }: { found: ShiftOverlaps | null }): ReactElement | null {
  if (!found || overlapCount(found) === 0) return null;
  const n = overlapCount(found);
  return (
    <Alert role="region" aria-label="Overlapping shifts" className="border-amber-500/50 text-amber-900 dark:text-amber-200">
      <AlertTriangle className="h-4 w-4" />
      <AlertTitle>{n === 1 ? "1 shift overlap" : `${n} shift overlaps`} with another branch</AlertTitle>
      <AlertDescription className="space-y-2">
        <ShiftOverlapList found={found} moreNote={(more) => `…and ${more} more. They'll show here as you fix these.`} />
        <p>For each one, change the shift here or at the other branch (or ask whoever manages it). Bookings stay safe: no one can be double-booked.</p>
      </AlertDescription>
    </Alert>
  );
}

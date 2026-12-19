"use client";

import { useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { previewTimezoneOverlaps } from "@/lib/actions/settings";
import { ShiftOverlapList, overlapCount, type ShiftOverlaps } from "@/components/schedules/shift-overlap-list";

interface Asking { timezone: string; found: ShiftOverlaps | null; canSeeSchedules: boolean } // found null: the check failed

/**
 * Before a timezone change is saved: if it would make more shifts here overlap shifts at another branch, ask first,
 * listing them (it can still be saved: it may be fixing a wrong timezone). If the check itself fails, it says so and
 * still offers to save (overlaps never allow a double-booking, and show on the Schedules page). `confirmTimezone` says whether to go on;
 * `savedToast` is the message once saved, pointing to the Schedules page if this person can open it.
 */
export function useTimezoneConfirm(): {
  confirmTimezone: (timezone: string) => Promise<boolean>;
  timezoneDialog: ReactElement | null;
  savedToast: (found?: ShiftOverlaps) => void;
} {
  const [asking, setAsking] = useState<Asking | null>(null);
  const answer = useRef<(go: boolean) => void>(() => {});
  const canSeeSchedules = useRef(false); // as of the last check

  async function confirmTimezone(timezone: string): Promise<boolean> {
    const result = await previewTimezoneOverlaps(timezone).catch(() => null);
    const found = result?.success ? result.data : null;
    if (found) canSeeSchedules.current = found.canSeeSchedules;
    if (found && overlapCount(found) === 0) return true;
    return new Promise<boolean>((resolve) => {
      answer.current = resolve;
      setAsking({ timezone, found, canSeeSchedules: canSeeSchedules.current });
    });
  }

  function close(go: boolean): void {
    setAsking(null);
    answer.current(go);
    answer.current = () => {}; // answered once only
  }

  const n = asking?.found ? overlapCount(asking.found) : 0;
  const timezoneDialog = asking && (
    <AlertDialog open onOpenChange={(open) => !open && close(false)}>
      <AlertDialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {asking.found ? <>Changing to {asking.timezone.replace(/_/g, " ")} creates {n === 1 ? "1 shift overlap" : `${n} shift overlaps`} with another branch</> : "Couldn't check for overlapping shifts"}
          </AlertDialogTitle>
          {!asking.found && (
            <AlertDialogDescription>Something went wrong, so we can&apos;t tell if this change would make any shifts overlap. You can save anyway, then check the Schedules page or ask someone who manages schedules.</AlertDialogDescription>
          )}
          {asking.found && <AlertDialogDescription>
            {asking.found.clashes.length > 0 ? "These shifts" : "Some shifts"} here would overlap the same people&apos;s shifts at another branch. Bookings stay safe: no one
            can be double-booked. You can save anyway and {asking.canSeeSchedules ? "fix the shifts on the Schedules page" : "ask someone who manages schedules to fix them"} afterwards.
          </AlertDialogDescription>}
        </AlertDialogHeader>
        {asking.found && asking.found.clashes.length > 0 && (
          <div className="text-sm">
            <ShiftOverlapList found={asking.found} moreNote={(more) => `…and ${more} more${asking.canSeeSchedules ? ", listed on the Schedules page after saving" : ""}.`} />
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => close(false)}>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => close(true)}>Save anyway</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
  // The server lists them only for someone who can open Schedules, so a list says so even when the check before had failed
  const savedToast = (found?: ShiftOverlaps): void => savedSettingsToast(found, canSeeSchedules.current || (found?.clashes.length ?? 0) > 0);
  return { confirmTimezone, timezoneDialog: timezoneDialog || null, savedToast };
}

/**
 * The message once settings are saved: with a timezone change that left shifts overlapping, a link to where they're
 * listed for someone who can open it, or who to ask for someone who can't.
 */
export function savedSettingsToast(found: ShiftOverlaps | undefined, canSeeSchedules: boolean): void {
  if (!found || overlapCount(found) === 0) {
    toast.success("Settings updated successfully");
    return;
  }
  const n = overlapCount(found);
  const overlaps = n === 1 ? "1 shift overlap" : `${n} shift overlaps`; // each one a pair: a shift here and one there
  if (!canSeeSchedules) {
    toast.success("Settings updated successfully", { duration: 8_000, description: `${overlaps} with another branch to fix. Ask someone who manages schedules.` });
    return;
  }
  toast.success("Settings updated successfully", {
    duration: 8_000,
    description: (
      // A new tab, so Settings stays as it was
      <a href="/dashboard/schedules" target="_blank" rel="noopener noreferrer" className="font-medium underline underline-offset-2">
        See the {overlaps} on the Schedules page<span className="sr-only"> (opens in a new tab)</span>
      </a>
    ),
  });
}

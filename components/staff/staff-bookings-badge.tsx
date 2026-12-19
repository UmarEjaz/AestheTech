"use client";

import { useState, useTransition, type ReactElement } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { saveStaffBranch, type StaffBranchRow } from "@/lib/actions/staff-transfer";
import { BookingsOffNote } from "./branch-bookings-notices";
import { orOffline } from "@/lib/types";

const ON = "takes";
const OFF = "doesnt";
const LOOK = "border-purple-200 bg-purple-100 text-purple-800 dark:border-purple-800 dark:bg-purple-900/30 dark:text-purple-400";
const LOOK_OFF = "border-border bg-muted text-muted-foreground";

interface StaffBookingsBadgeProps {
  userId: string;
  personName: string;
  /** Their row for the branch you're using now. */
  row: StaffBranchRow;
  timezone: string;
}

/**
 * Whether clients can book them at this branch, at the top of their profile: a dropdown when you may change it.
 * Switching it off asks first, and lists the bookings they already have (they stay theirs unless reassigned).
 */
export function StaffBookingsBadge({ userId, personName, row, timezone }: StaffBookingsBadgeProps): ReactElement | null {
  const [isPending, startTransition] = useTransition();
  const [confirmOff, setConfirmOff] = useState(false);
  const m = row.membership;
  if (!m) return null;
  const label = m.isServiceProvider ? "Takes bookings" : "Doesn't take bookings";
  if (!row.canEdit) return <Badge className={`border ${m.isServiceProvider ? LOOK : LOOK_OFF}`}>{label}</Badge>;

  function save(bookable: boolean): void {
    startTransition(async () => {
      const result = await orOffline(saveStaffBranch({ userId, salonId: row.salonId, isServiceProvider: bookable, editOnly: true }));
      if (!result.success) {
        toast.error(result.error);
        return;
      }
      setConfirmOff(false);
      toast.success(bookable ? `Clients can now book ${personName} at ${row.name}.` : `Clients can no longer book ${personName} at ${row.name}.`);
    });
  }

  return (
    <>
      <Select value={m.isServiceProvider ? ON : OFF} onValueChange={(v) => (v === ON ? save(true) : setConfirmOff(true))} disabled={isPending}>
        <SelectTrigger aria-label={`Bookings at ${row.name}`} className={`h-6 w-auto gap-1 rounded-full border px-2.5 py-0 text-xs font-semibold ${m.isServiceProvider ? LOOK : LOOK_OFF}`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ON}>Takes bookings</SelectItem>
          <SelectItem value={OFF}>Doesn&apos;t take bookings</SelectItem>
        </SelectContent>
      </Select>
      {confirmOff && (
        <AlertDialog open onOpenChange={(open) => !open && !isPending && setConfirmOff(false)}>
          <AlertDialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
            <AlertDialogHeader>
              <AlertDialogTitle>Stop new bookings for {personName} at {row.name}?</AlertDialogTitle>
            </AlertDialogHeader>
            <BookingsOffNote userId={userId} personName={personName} row={row} timezone={timezone} plain />
            <AlertDialogFooter>
              <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
              <Button onClick={() => save(false)} disabled={isPending}>
                {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Stop new bookings
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  );
}

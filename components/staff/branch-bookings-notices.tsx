"use client";

import { useCallback, useState, type ReactElement } from "react";
import { CheckCircle2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import type { StaffBranchRow } from "@/lib/actions/staff-transfer";
import { UpcomingBookingsList, type BookingsStatus } from "./upcoming-bookings-list";

/** "1 upcoming booking", "3 upcoming bookings". */
export const bookingsWord = (n: number): string => `${n.toLocaleString()} upcoming ${n === 1 ? "booking" : "bookings"}`;
const itThem = (n: number): string => (n === 1 ? "it" : "them");

/**
 * When they can't be reassigned in the list: at another branch, switch there; here, or where you may not see
 * appointments (`hidden`: only the count was given), it takes someone who may change appointments there.
 */
export function elsewhereHint(n: number, row: Pick<StaffBranchRow, "isCurrent" | "name">, hidden = false): string {
  if (hidden && !row.isCurrent) return ` Ask someone who can change appointments at ${row.name} to reassign ${itThem(n)}.`;
  if (!row.isCurrent) return ` To reassign ${n === 1 ? "this booking" : "any of these bookings"}, switch to ${row.name}.`;
  return ` Ask someone who can change appointments to reassign ${itThem(n)}.`;
}

/**
 * Switching bookings off only stops new ones; the bookings already made are listed, to give any to someone else.
 * A yellow note on the page; `plain` inside a pop-up, which already asks for attention.
 */
export function BookingsOffNote({ userId, personName, row, timezone, plain = false }: { userId: string; personName: string; row: StaffBranchRow; timezone: string; plain?: boolean }): ReactElement {
  const [status, setStatus] = useState<BookingsStatus | null | undefined>(undefined);
  const left = status?.left ?? 0;
  return (
    <div className={plain ? "space-y-3 text-sm text-muted-foreground" : "space-y-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm dark:border-amber-900/50 dark:bg-amber-950/30"}>
      <p>
        {plain ? "Clients" : "Once saved, clients"} will no longer be able to book appointments with {personName} at {row.name}.
        {status?.left === 0 && ` ${personName} has no upcoming bookings there.`}
        {status && left > 0 &&
          (status.canReassign
            ? ` ${personName}'s ${bookingsWord(left)} will remain assigned to ${personName} unless you reassign ${itThem(left)} to another staff member below.`
            : ` ${personName}'s ${bookingsWord(left)} will remain assigned to ${personName}.${elsewhereHint(left, row, status.hidden)}`)}
      </p>
      <UpcomingBookingsList userId={userId} salonId={row.salonId} timezone={timezone} onStatus={setStatus} />
    </div>
  );
}

interface ConfirmRemoveProps {
  userId: string;
  personName: string;
  row: StaffBranchRow;
  timezone: string;
  onClose: () => void;
  isPending: boolean;
  onConfirm: () => void;
}

/**
 * Unticking "Works here" asks first, and says what happens next. Someone with bookings still to come there can't
 * be removed until those are given to someone else: they're listed (reassignable right there), the bottom says
 * how many are left, and Remove turns on once none are. Cancel leaves them working there.
 */
export function ConfirmRemove({ userId, personName, row, timezone, onClose, isPending, onConfirm }: ConfirmRemoveProps): ReactElement {
  // undefined while checking; null if the check failed (the server checks again on Remove)
  const [status, setStatus] = useState<BookingsStatus | null | undefined>(undefined);
  // Did they have bookings here when the box opened? Then the bottom keeps count until all are reassigned
  const [hadBookings, setHadBookings] = useState(false);
  const onStatus = useCallback((next: BookingsStatus | null): void => {
    setStatus(next);
    if (next && next.left > 0) setHadBookings(true);
  }, []);
  const left = status?.left ?? 0;
  const blocked = left > 0;
  return (
    <AlertDialog open onOpenChange={(next) => !next && !isPending && onClose()}>
      <AlertDialogContent className="sm:max-w-2xl">
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {personName} from {row.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            {status === undefined
              ? `Checking ${personName}'s bookings at ${row.name}…`
              : blocked
              ? `${personName} still has ${bookingsWord(left)} at ${row.name}. Please reassign ${left === 1 ? "the booking" : "these bookings"} to another staff member before removing ${personName} from ${row.name}.${status?.canReassign ? "" : elsewhereHint(left, row, status?.hidden)}`
              : `${personName} will be removed from ${row.name}'s staff list and can no longer be booked there. ${
                  row.isCurrent
                    ? `Since you're signed in to ${row.name}, this profile will close and you'll return to the staff list.`
                    : row.roles.length > 0 ? `To add ${personName} back later, tick "Works here" again.` : ""
                }`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <UpcomingBookingsList userId={userId} salonId={row.salonId} timezone={timezone} onStatus={onStatus} />
        <AlertDialogFooter className="sm:items-center sm:justify-between">
          <span className="text-sm" role="status">
            {hadBookings && (blocked ? (
              <span className="text-amber-700 dark:text-amber-400">{left.toLocaleString()} left to reassign</span>
            ) : (
              <span className="flex items-center gap-1.5 text-green-700 dark:text-green-400">
                <CheckCircle2 className="h-4 w-4" /> All bookings reassigned
              </span>
            ))}
          </span>
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <AlertDialogCancel disabled={isPending}>{blocked ? "Close" : "Cancel"}</AlertDialogCancel>
            {/* A plain button, so the box stays open (with a spinner) until the removal is done */}
            <Button variant="destructive" onClick={onConfirm} disabled={isPending || status === undefined || blocked}>
              {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Remove
            </Button>
          </div>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

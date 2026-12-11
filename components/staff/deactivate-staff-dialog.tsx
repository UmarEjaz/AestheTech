"use client";

import type { ReactElement } from "react";
import { Loader2 } from "lucide-react";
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
import { BookingsAtBranches, useEveryBranchRefusal } from "./bookings-at-branches";

interface DeactivateStaffDialogProps {
  userId: string;
  /** First name, and full name. */
  personName: string;
  fullName: string;
  timezone: string;
  isPending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * Asks before deactivating someone, on their profile and in the staff list alike: says what it means, and lists
 * their upcoming bookings at every branch so you can give them to someone else first. It warns but doesn't block.
 * It counts at every branch, so if you aren't above them at every branch they work at, it says so instead.
 */
export function DeactivateStaffDialog({ userId, personName, fullName, timezone, isPending, onCancel, onConfirm }: DeactivateStaffDialogProps): ReactElement {
  const refusal = useEveryBranchRefusal(userId);
  return (
    <AlertDialog open onOpenChange={(open) => !open && !isPending && onCancel()}>
      <AlertDialogContent className="sm:max-w-2xl">
        <AlertDialogHeader>
          <AlertDialogTitle>Deactivate {fullName}?</AlertDialogTitle>
          <AlertDialogDescription>
            {personName} won&apos;t be able to sign in, and clients won&apos;t be able to book {personName} at any branch. Bookings already made stay with {personName} unless you reassign them. You can make {personName} active again at any time.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {refusal === undefined && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Checking…
          </p>
        )}
        {refusal && <p className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm">{refusal}</p>}
        {refusal === null && (
          <div className="max-h-[60vh] overflow-y-auto">
            <BookingsAtBranches userId={userId} personName={personName} timezone={timezone} />
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isPending}>{refusal ? "Close" : "Cancel"}</AlertDialogCancel>
          {refusal === null && (
            <Button variant="destructive" onClick={onConfirm} disabled={isPending}>
              {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Deactivate
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

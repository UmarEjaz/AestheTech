"use client";

import { useCallback, useState, useTransition, type ReactElement } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { addTimeOff, type TimeOffItem } from "@/lib/actions/time-off";
import { formatDateOnly, formatInTz } from "@/lib/utils/timezone";
import { TwoWayToggle } from "@/components/ui/two-way-toggle";
import { BookingsAtBranches, useEveryBranchRefusal } from "./bookings-at-branches";
import { orOffline } from "@/lib/types";

interface AddTimeOffDialogProps {
  staffId: string;
  personName: string;
  /** The branch's timezone: "today" there is the earliest day that can be picked. */
  timezone: string;
  onClose: () => void;
  onAdded: (item: TimeOffItem) => void;
}

/** A day off as "Mon 14 Dec", or with the year: "Mon 14 Dec 2026". */
export const nice = (d: string, year = false): string => formatDateOnly(new Date(`${d}T00:00:00Z`), year ? "EEE d MMM yyyy" : "EEE d MMM");

/**
 * Pick the first and last day off and, if you like, why. Any bookings they already have on those days, at any
 * branch, are listed straight away, to reassign; they aren't moved for you, and don't stop the time off being saved.
 */
export function AddTimeOffDialog({ staffId, personName, timezone, onClose, onAdded }: AddTimeOffDialogProps): ReactElement {
  // Worked out when the box opens, so a page left open overnight still starts on the right day
  const [today] = useState(() => formatInTz(new Date(), "yyyy-MM-dd", timezone));
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [oneDay, setOneDay] = useState(true);
  const lastDay = oneDay ? from : to;
  const [reason, setReason] = useState("");
  // How many bookings they have on those days, at every branch (null until known). Kept with the days it's for,
  // so changing the dates never shows the old days' count
  const range = `${from}:${lastDay}`;
  const [bookedFor, setBookedFor] = useState<{ range: string; n: number | null }>({ range: "", n: null });
  const booked = bookedFor.range === range ? bookedFor.n : null;
  // Steady per range, so reporting a total doesn't re-render the list into reporting it again
  const onTotal = useCallback((n: number | null) => setBookedFor({ range, n }), [range]);
  const [isPending, startTransition] = useTransition();
  const valid = from >= today && lastDay >= from;
  // Time off counts at every branch: you must be above them at every branch they work at (not your own)
  const refusal = useEveryBranchRefusal(staffId);

  function save(): void {
    startTransition(async () => {
      const result = await orOffline(addTimeOff({ staffId, from, to: lastDay, reason: reason.trim() || undefined }));
      if (!result.success) {
        toast.error(result.error);
        return;
      }
      toast.success(`Time off added for ${personName}: ${from === lastDay ? nice(from) : `${nice(from)} – ${nice(lastDay)}`}.`);
      onAdded(result.data);
      onClose();
    });
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !isPending && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Add time off for {personName}</DialogTitle>
          <DialogDescription>{personName} will be unavailable for bookings at all branches during the selected time off.</DialogDescription>
        </DialogHeader>
        {refusal === undefined && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Checking…
          </p>
        )}
        {refusal && <p className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm">{refusal}</p>}
        {refusal === null && (
          <>
            {/* One row: the day off (or first and last day, sharing the space equally), then the Single / Multiple switch
                at the end, which stays put when flipped. The reason sits below. */}
            <div className="grid items-end gap-4 sm:grid-cols-[1fr_1fr_auto]">
              <div className={oneDay ? "space-y-1.5 sm:col-span-2" : "space-y-1.5"}>
                <Label htmlFor="time-off-from">{oneDay ? "Day off" : "First day off"}</Label>
                <Input id="time-off-from" type="date" min={today} value={from} onChange={(e) => { setFrom(e.target.value); if (e.target.value > to) setTo(e.target.value); }} />
              </div>
              {!oneDay && (
                <div className="space-y-1.5">
                  <Label htmlFor="time-off-to">Last day off</Label>
                  <Input id="time-off-to" type="date" min={from} value={to} onChange={(e) => setTo(e.target.value)} />
                </div>
              )}
              <div className="flex h-10 items-center">
                <TwoWayToggle label="How long" left={{ label: "Single day" }} right={{ label: "Multiple days" }} value={oneDay ? "left" : "right"} onChange={(v) => setOneDay(v === "left")} />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="time-off-reason">Reason (optional)</Label>
              <Input id="time-off-reason" maxLength={200} placeholder="e.g. Holiday, Sick day, Training" value={reason} onChange={(e) => setReason(e.target.value)} />
            </div>
            {!valid && (
              <p className="text-sm text-destructive">{!from || !lastDay ? "Pick the days off." : from < today ? "Pick today or a later day." : "The last day off can't be before the first."}</p>
            )}
            {valid && (
              <div className="space-y-2">
                {booked !== null && booked > 0 && (
                  <p className="text-sm">
                    {personName} already has {booked.toLocaleString()} {booked === 1 ? "booking" : "bookings"} {oneDay ? "that day" : "on these days"}. {booked === 1 ? "It stays" : "They stay"} with {personName} unless you reassign {booked === 1 ? "it" : "them"}.
                  </p>
                )}
                {/* Time off counts at every branch, so their bookings at every branch are listed */}
                <BookingsAtBranches key={range} userId={staffId} personName={personName} timezone={timezone} within={{ from, to: lastDay }} noneText={null} onTotal={onTotal} />
              </div>
            )}
          </>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={isPending}>{refusal ? "Close" : "Cancel"}</Button>
          {refusal === null && (
            <Button onClick={save} disabled={isPending || !valid}>
              {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Add time off
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

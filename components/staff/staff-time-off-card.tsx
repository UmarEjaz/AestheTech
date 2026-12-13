"use client";

import { useState, useTransition, type ReactElement } from "react";
import { CalendarOff, Loader2, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getTimeOff, removeTimeOff, type TimeOffItem } from "@/lib/actions/time-off";
import { formatInTz } from "@/lib/utils/timezone";
import { AddTimeOffDialog, nice } from "./add-time-off-dialog";
import { orOffline } from "@/lib/types";

interface StaffTimeOffCardProps {
  staffId: string;
  personName: string;
  items: TimeOffItem[];
  /** More time off comes after `items`, loaded with "Show more". */
  hasMore?: boolean;
  canAdd: boolean;
  canRemove: boolean;
  timezone: string;
}

/** Soonest first, as the server pages them (by start day, then id). */
const byDate = (a: TimeOffItem, b: TimeOffItem): number => a.from.localeCompare(b.from) || a.id.localeCompare(b.id);
const when = (t: TimeOffItem): string => (t.from === t.to ? nice(t.from, true) : `${nice(t.from)} – ${nice(t.to, true)}`);

/** Their days off from today on (holidays, sick days...), with Add and Remove for those allowed. */
export function StaffTimeOffCard({ staffId, personName, items: initial, hasMore: initialMore = false, canAdd, canRemove, timezone }: StaffTimeOffCardProps): ReactElement {
  const [items, setItems] = useState(initial);
  const [hasMore, setHasMore] = useState(initialMore);
  const [loadingMore, setLoadingMore] = useState(false);
  // The last one loaded from the server: where "Show more" goes on from (one added here may sort later)
  const [loadedTo, setLoadedTo] = useState(initial.at(-1));
  // When the profile is refreshed (someone else changed their time off), show the fresh list
  const [shown, setShown] = useState(initial);
  if (shown !== initial) {
    setShown(initial);
    setItems(initial);
    setHasMore(initialMore);
    setLoadedTo(initial.at(-1));
  }

  async function showMore(): Promise<void> {
    setLoadingMore(true);
    const result = await orOffline(getTimeOff(staffId, loadedTo && { from: loadedTo.from, id: loadedTo.id }));
    setLoadingMore(false);
    if (!result.success) return void toast.error(result.error);
    // One just added may already be shown: never twice
    setItems((now) => [...now, ...result.data.items.filter((t) => !now.some((x) => x.id === t.id))].sort(byDate)); // one added meanwhile may fall later
    setHasMore(result.data.hasMore);
    setLoadedTo(result.data.items.at(-1) ?? loadedTo);
  }
  const [adding, setAdding] = useState(false);
  const [isPending, startTransition] = useTransition();
  // Which row is being removed, so only its button spins
  const [removingId, setRemovingId] = useState<string | null>(null);
  // The time off waiting for "Remove?" to be confirmed (a mis-tap shouldn't reopen a holiday for booking)
  const [confirming, setConfirming] = useState<TimeOffItem | null>(null);

  function remove(t: TimeOffItem): void {
    setRemovingId(t.id);
    startTransition(async () => {
      const result = await orOffline(removeTimeOff(t.id));
      if (!result.success) {
        toast.error(result.error);
        return;
      }
      setItems((now) => now.filter((x) => x.id !== t.id));
      toast.success(`${personName}'s time off on ${when(t)} removed. ${personName} can be booked then again.`);
    });
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between space-y-0">
        <div className="space-y-1.5">
          <CardTitle className="text-base">Time off</CardTitle>
          <CardDescription>Days {personName} is away. Clients cannot book appointments with {personName} during this time off.</CardDescription>
        </div>
        {canAdd && (
          <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
            <Plus className="mr-2 h-4 w-4" /> Add time off
          </Button>
        )}
      </CardHeader>
      <CardContent>
        {items.length === 0 ? (
          // With more still to load (all shown were removed), the button below says so instead
          !hasMore && <p className="text-sm text-muted-foreground">No time off coming up.</p>
        ) : (
          <ul className="max-h-96 divide-y overflow-y-auto rounded-md border" aria-label="Time off">
            {items.map((t) => (
              <li key={t.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                <span className="flex min-w-0 items-center gap-2">
                  <CalendarOff className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="font-medium">{when(t)}</span>
                  {t.reason && <span className="truncate text-muted-foreground">· {t.reason}</span>}
                  <span className="hidden truncate text-xs text-muted-foreground sm:inline">
                    · Added{t.addedBy ? ` by ${t.addedBy}` : ""} on {formatInTz(t.addedAt, "d MMM yyyy", timezone)}
                  </span>
                </span>
                {canRemove && (
                  <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0 text-destructive hover:text-destructive" disabled={isPending} onClick={() => setConfirming(t)} aria-label={`Remove time off on ${when(t)}`}>
                    {isPending && removingId === t.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {hasMore && (
          <Button variant="outline" size="sm" className="mt-3 w-full" disabled={loadingMore} onClick={() => void showMore()}>
            {loadingMore && <Loader2 className="mr-2 h-4 w-4 animate-spin" />} Show more time off
          </Button>
        )}
      </CardContent>
      <AlertDialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {personName}&apos;s time off{confirming ? ` on ${when(confirming)}` : ""}?</AlertDialogTitle>
            <AlertDialogDescription>Clients will be able to book {personName} on those days again.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction onClick={() => confirming && remove(confirming)} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">Remove</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {adding && (
        <AddTimeOffDialog
          staffId={staffId}
          personName={personName}
          timezone={timezone}
          onClose={() => setAdding(false)}
          onAdded={(t) => setItems((now) => [...now, t].sort(byDate))}
        />
      )}
    </Card>
  );
}

"use client";

import { useEffect, useRef, useState, useTransition, type ReactElement } from "react";
import { CheckCircle2, ChevronLeft, ChevronRight, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatInTz } from "@/lib/utils/timezone";
import { getUpcomingBookings, reassignBooking, type BookingsCursor, type DayRange, type UpcomingBooking, type UpcomingBookingsPage } from "@/lib/actions/staff-bookings";

/** What the list tells its caller: how many are still with the person, and whether you can reassign them here. */
export interface BookingsStatus {
  left: number;
  canReassign: boolean;
  /** Only how many: you may not see appointments there, so switching there wouldn't let you reassign them either. */
  hidden?: boolean;
}

interface UpcomingBookingsListProps {
  userId: string;
  salonId: string;
  /** Fallback only: times are shown in the branch's own timezone, which comes with the bookings. */
  timezone: string;
  /** Only bookings on these days (e.g. during some time off). */
  within?: DayRange;
  /** Told once known, and after each reassignment (null if they couldn't be loaded). */
  onStatus: (status: BookingsStatus | null) => void;
}

const WHEN = "EEE d MMM yyyy, h:mm a";

/** Which list and page is showing, so ticks kept through a reload never carry over to another. */
const pageKey = (userId: string, salonId: string, after: BookingsCursor | null, within?: DayRange): string =>
  JSON.stringify([userId, salonId, after, within?.from ?? null, within?.to ?? null]);

/** Pick someone else for a booking; anyone already booked or not working then is shown but can't be picked. */
function ReassignPicker({ booking, people, disabled, onPick }: { booking: UpcomingBooking; people: { id: string; name: string }[]; disabled: boolean; onPick: (id: string) => void }): ReactElement {
  if (people.length === 0) return <span className="shrink-0 text-xs text-muted-foreground">No one else is available to take this booking.</span>;
  return (
    <Select value="" onValueChange={onPick} disabled={disabled}>
      <SelectTrigger className="h-8 w-48 shrink-0 text-xs" aria-label={`Reassign ${booking.clientName}'s booking`}>
        <SelectValue placeholder="Reassign to…" />
      </SelectTrigger>
      <SelectContent>
        {people.map((p) => {
          const why = booking.busyIds.includes(p.id) ? "busy then" : booking.offIds.includes(p.id) ? "not working then" : null;
          return (
            <SelectItem key={p.id} value={p.id} disabled={why !== null}>
              {p.name}{why && <span className="text-muted-foreground"> ({why})</span>}
            </SelectItem>
          );
        })}
      </SelectContent>
    </Select>
  );
}

/**
 * A person's upcoming bookings at one branch, ten at a time. Where you may change appointments at the branch
 * you're using, each can be reassigned right here; a reassigned one stays in the list, ticked, so you can see
 * what's done and what's left.
 */
export function UpcomingBookingsList({ userId, salonId, timezone, within, onStatus }: UpcomingBookingsListProps): ReactElement | null {
  // Where each page we've visited starts; the last is the one showing
  const [starts, setStarts] = useState<(BookingsCursor | null)[]>([null]);
  const [data, setData] = useState<UpcomingBookingsPage | null>(null);
  const [failed, setFailed] = useState(false);
  // Bumped by "Try again" to load the same page once more
  const [attempt, setAttempt] = useState(0);
  // Reassigned while this page has been showing: booking id → the booking and who it went to
  const [done, setDone] = useState<Map<string, { booking: UpcomingBooking; to: string }>>(new Map());
  // Set by a refusal to this page's key: its next load keeps what's ticked (the server no longer lists those as theirs)
  const keepFor = useRef<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const after = starts[starts.length - 1];

  useEffect(() => {
    let live = true;
    const key = pageKey(userId, salonId, after, within);
    const keep = keepFor.current === key; // only this same page again; any other list starts fresh
    keepFor.current = null;
    startTransition(async () => {
      // A dropped connection counts as a failed load (shown in the box), never an error that breaks the page
      const result = await getUpcomingBookings({ userId, salonId, after, ...(within && { within }) }).catch(() => ({ success: false as const, error: "" }));
      if (!live) return;
      setFailed(!result.success);
      if (result.success) {
        setData(result.data);
        // Kept, except any listed as theirs again (e.g. given back meanwhile)
        setDone((prev) => (keep ? new Map([...prev].filter(([id]) => !result.data.items.some((i) => i.id === id))) : new Map()));
      } else if (keep) keepFor.current = key; // "Try again" keeps them too
      onStatus(result.success ? { left: result.data.total, canReassign: Boolean(result.data.reassignTo), ...(result.data.countOnly && { hidden: true }) } : null);
    });
    return () => {
      live = false;
    };
  }, [userId, salonId, after, within?.from, within?.to, onStatus, attempt]); // eslint-disable-line react-hooks/exhaustive-deps

  function reassign(b: UpcomingBooking, toStaffId: string): void {
    startTransition(async () => {
      const result = await reassignBooking({ appointmentId: b.id, fromStaffId: userId, toStaffId, seenStart: b.startTime, seenLines: b.lineIds }).catch(() => null);
      if (!result) {
        toast.error("Couldn't reassign this booking. Check the connection and try again.");
        return;
      }
      if (!result.success) {
        // Refused (e.g. changed since the list loaded, or that person can't take it): load the list again, so the next try uses it as it is now
        toast.error(result.error);
        keepFor.current = pageKey(userId, salonId, after, within);
        setAttempt((n) => n + 1);
        return;
      }
      toast.success(`${b.clientName}'s ${b.services.join(", ")} on ${formatInTz(b.startTime, WHEN, data?.timezone ?? timezone)} is now with ${result.data.toName}.`);
      const next = new Map(done).set(b.id, { booking: b, to: result.data.toName }); // pickers are disabled while this runs, so `done` is current
      setDone(next);
      // The total counts only what's still listed as theirs (ones ticked before a reload are already left out)
      if (data) onStatus({ left: Math.max(0, data.total - data.items.filter((i) => next.has(i.id)).length), canReassign: true });
    });
  }

  if (failed) {
    return (
      <p className="flex flex-wrap items-center gap-2 text-sm text-destructive">
        Couldn&apos;t load the bookings.
        <Button variant="outline" size="sm" className="h-7" disabled={isPending} onClick={() => setAttempt((n) => n + 1)}>
          {isPending && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />} Try again
        </Button>
      </p>
    );
  }
  if (!data) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Checking bookings…
      </p>
    );
  }
  // This page's bookings, with any ticked here that a reload no longer lists, in time order
  const rows = [...data.items, ...[...done.values()].map((d) => d.booking).filter((b) => !data.items.some((i) => i.id === b.id))].sort((x, y) => x.startTime.localeCompare(y.startTime) || x.id.localeCompare(y.id));
  if (rows.length === 0 && starts.length === 1) return null;

  const last = data.items[data.items.length - 1];
  return (
    <div className="space-y-2">
      <ul className={`max-h-72 divide-y overflow-y-auto rounded-md border bg-background ${isPending ? "opacity-60" : ""}`} aria-label="Upcoming bookings">
        {rows.map((b) => {
          const to = done.get(b.id)?.to;
          return (
            <li key={b.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
              <div className="min-w-0">
                <div className="font-medium">{formatInTz(b.startTime, WHEN, data.timezone)}</div>
                <div className="truncate text-muted-foreground">{b.clientName} · {b.services.join(", ")}</div>
              </div>
              {to ? (
                <span className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-green-700 dark:text-green-400">
                  <CheckCircle2 className="h-4 w-4" /> Reassigned to {to}
                </span>
              ) : (
                data.reassignTo && <ReassignPicker booking={b} people={data.reassignTo} disabled={isPending} onPick={(id) => reassign(b, id)} />
              )}
            </li>
          );
        })}
      </ul>
      {(starts.length > 1 || data.hasMore) && (
        <div className="flex items-center justify-end gap-2 text-xs text-muted-foreground">
          <span>{(data.before + 1).toLocaleString()}–{(data.before + data.items.length).toLocaleString()} of {data.total.toLocaleString()}</span>
          <Button variant="outline" size="icon" className="h-7 w-7" aria-label="Previous page" disabled={isPending || starts.length <= 1} onClick={() => setStarts(starts.slice(0, -1))}>
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <Button variant="outline" size="icon" className="h-7 w-7" aria-label="Next page" disabled={isPending || !data.hasMore || !last} onClick={() => setStarts([...starts, { startTime: last.startTime, id: last.id }])}>
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>
      )}
    </div>
  );
}

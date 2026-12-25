"use client";

import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { Loader2 } from "lucide-react";
import { getStaffBranches, type StaffBranchRow } from "@/lib/actions/staff-transfer";
import { getEveryBranchRefusal } from "@/lib/actions/user";
import type { DayRange } from "@/lib/actions/staff-bookings";
import { UpcomingBookingsList, type BookingsStatus } from "./upcoming-bookings-list";
import { bookingsWord, elsewhereHint } from "./branch-bookings-notices";


interface BookingsAtBranchesProps {
  userId: string;
  /** First name. */
  personName: string;
  /** Fallback only: each branch's times are shown in its own timezone. */
  timezone: string;
  /** Only bookings on these days, in each branch's calendar (e.g. some time off). */
  within?: DayRange;
  /** Said when there are none anywhere; null to say nothing. */
  noneText?: string | null;
  /** Told the number still with them across every branch, once every branch has reported (null if one couldn't load). */
  onTotal?: (left: number | null) => void;
}

/**
 * For a box making a change that counts at every branch (deactivate, time off): undefined while checking, null
 * if you may, or why not (you must be above them at every branch they work at; never yourself, but the org owner).
 */
export function useEveryBranchRefusal(userId: string): string | null | undefined {
  const [refusal, setRefusal] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    getEveryBranchRefusal(userId).then((result) => {
      if (live) setRefusal(result.success ? result.data : result.error);
    }).catch(() => live && setRefusal("Couldn't check. Try again in a moment."));
    return () => {
      live = false;
    };
  }, [userId]);
  return refusal;
}

/** The total across branches, known once every branch has reported; told to `onTotal` then and whenever it changes
 *  (as null when a branch's failed to load: a count missing that branch's bookings would be wrong). */
function useTotal(rows: StaffBranchRow[] | null | undefined, statuses: Record<string, BookingsStatus | null>, onTotal?: (left: number | null) => void): { known: boolean; total: number } {
  const known = rows ? rows.every((r) => r.salonId in statuses) : false;
  const complete = known && (rows ?? []).every((r) => statuses[r.salonId] !== null);
  const total = rows?.reduce((sum, r) => sum + (statuses[r.salonId]?.left ?? 0), 0) ?? 0;
  useEffect(() => {
    if (known) onTotal?.(complete ? total : null);
  }, [known, complete, total, onTotal]);
  return { known, total };
}

/**
 * A person's upcoming bookings at every branch they work at, grouped by branch (the one you're using first), for
 * a change that affects them everywhere, like deactivating them. Bookings at the branch you're using can be
 * reassigned right here; for another branch it says to switch there. Branches with none are left out.
 */
export function BookingsAtBranches({ userId, personName, timezone, within, noneText, onTotal }: BookingsAtBranchesProps): ReactElement {
  // undefined while loading; null if they couldn't be loaded
  const [rows, setRows] = useState<StaffBranchRow[] | null | undefined>(undefined);
  // Per branch: undefined while checking, null if its bookings couldn't be loaded
  const [statuses, setStatuses] = useState<Record<string, BookingsStatus | null>>({});

  useEffect(() => {
    let live = true;
    getStaffBranches(userId).then((result) => {
      if (!live) return;
      setRows(result.success ? result.data.filter((r) => r.membership).sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent)) : null);
    }).catch(() => live && setRows(null));
    return () => {
      live = false;
    };
  }, [userId]);

  // One steady callback per branch, so each list doesn't reload when another reports in
  const callbacks = useRef(new Map<string, (status: BookingsStatus | null) => void>());
  const onStatusFor = useCallback((salonId: string): ((status: BookingsStatus | null) => void) => {
    if (!callbacks.current.has(salonId)) callbacks.current.set(salonId, (status) => setStatuses((prev) => ({ ...prev, [salonId]: status })));
    return callbacks.current.get(salonId)!;
  }, []);

  const { known, total } = useTotal(rows, statuses, onTotal);

  if (rows === null) return <p className="text-sm text-destructive">Couldn&apos;t load {personName}&apos;s bookings. Try again in a moment.</p>;
  const none = noneText === undefined ? `${personName} has no upcoming bookings at any branch.` : noneText;

  return (
    <div className="space-y-3">
      {!known && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Checking {personName}&apos;s bookings…
        </p>
      )}
      {rows && known && total === 0 && none && rows.every((r) => statuses[r.salonId]) && <p className="text-sm text-muted-foreground">{none}</p>}
      {rows?.map((row, _i, all) => {
        const status = statuses[row.salonId];
        // Hidden until every branch has reported, so the box doesn't jump; and when there's nothing there
        const shown = known && status !== undefined && (status === null || status.left > 0);
        return (
          <section key={row.salonId} className={shown ? "space-y-2" : "hidden"} aria-label={`Bookings at ${row.name}`}>
            {status && (
              <p className="text-sm">
                <span className="font-medium">{row.name}{row.isCurrent && all.length > 1 && " (this branch)"}</span>
                <span className="text-muted-foreground">: {bookingsWord(status.left)}.{!status.canReassign && elsewhereHint(status.left, row, status.hidden)}</span>
              </p>
            )}
            <UpcomingBookingsList userId={userId} salonId={row.salonId} timezone={timezone} within={within} onStatus={onStatusFor(row.salonId)} />
          </section>
        );
      })}
    </div>
  );
}

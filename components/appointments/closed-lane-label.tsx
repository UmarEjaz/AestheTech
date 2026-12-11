"use client";

import type { ReactElement } from "react";
import { CalendarOff } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import type { DaysOff } from "./lane-staff";

/** The note under a lane's name on a day the person is off, with the reason on hover. */
export function DayOffLaneLabel({ firstName, off }: { firstName: string; off: DaysOff }): ReactElement {
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="flex items-center justify-center gap-1 truncate text-[10px] font-normal text-muted-foreground">
            <CalendarOff className="h-3 w-3 shrink-0" aria-hidden />
            <span className="truncate">Off{off.reason ? ` · ${off.reason}` : ""}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-64 text-left">
          <p>{firstName} is off this day{off.reason ? ` (${off.reason})` : ""}, so can&apos;t be booked. Bookings already made still show here.</p>
          {off.addedBy && <p className="mt-1">Added by {off.addedBy}.</p>}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/**
 * The note under a closed lane's name. It's cut short in narrow (week) lanes, so hovering it explains in full
 * (keyboard users hear the same as they move onto the lane, so it isn't a tab stop of its own in every lane) — and, for someone who can manage staff, how to turn bookings back on.
 */
export function ClosedLaneLabel({ firstName, canManageStaff }: { firstName: string; canManageStaff: boolean }): ReactElement {
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="flex items-center justify-center gap-1 truncate text-[10px] font-normal text-muted-foreground">
            <CalendarOff className="h-3 w-3 shrink-0" aria-hidden />
            <span className="truncate">Doesn&apos;t take bookings</span>
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-64 text-left">
          <p>{firstName} doesn&apos;t take bookings. Bookings already made still show here.</p>
          {canManageStaff && (
            <p className="mt-1">To turn bookings back on, open {firstName}&apos;s profile under Staff and switch on &quot;Takes bookings&quot;.</p>
          )}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

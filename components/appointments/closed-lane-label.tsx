"use client";

import { useState, type ReactElement, type ReactNode } from "react";
import { CalendarOff } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { turnBackOnHint, type DaysOff } from "./lane-staff";

/**
 * A lane note that explains itself in full on hover, or while the calendar's keyboard highlight is in that lane
 * (`open`) — so keyboard users see it without an extra Tab stop in every lane. Escape closes it until the highlight
 * moves to another lane.
 */
function LaneNote({ text, open = false, children }: { text: string; open?: boolean; children: ReactNode }): ReactElement {
  const [hovered, setHovered] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    // The highlight came into (or left) this lane: a fresh start
    setWasOpen(open);
    setDismissed(false);
  }
  // Only Escape closes it for the keyboard highlight; the pointer passing over and leaving just ends the hover
  const onOpenChange = (next: boolean): void => setHovered(next);
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip open={(open && !dismissed) || hovered} onOpenChange={onOpenChange}>
        <TooltipTrigger asChild>
          <span className="flex items-center justify-center gap-1 truncate text-[10px] font-normal text-muted-foreground">
            <CalendarOff className="h-3 w-3 shrink-0" aria-hidden />
            <span className="truncate">{text}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-64 text-left" onEscapeKeyDown={() => setDismissed(true)}>{children}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/** The note under a lane's name on a day the person is off, with the reason. */
export function DayOffLaneLabel({ firstName, off, open }: { firstName: string; off: DaysOff; open?: boolean }): ReactElement {
  return (
    <LaneNote text={`Off${off.reason ? ` · ${off.reason}` : ""}`} open={open}>
      <p>{firstName} is off this day{off.reason ? ` (${off.reason})` : ""}, so they can&apos;t be booked. Existing bookings will still appear here.</p>
      {off.addedBy && <p className="mt-1">Time off added by {off.addedBy}.</p>}
    </LaneNote>
  );
}

/** The note under a closed lane's name — and, for someone who can manage staff, how to turn bookings back on. */
export function ClosedLaneLabel({ firstName, canManageStaff, open }: { firstName: string; canManageStaff: boolean; open?: boolean }): ReactElement {
  return (
    <LaneNote text="Doesn't take bookings" open={open}>
      <p>{firstName} doesn&apos;t take bookings. Existing bookings will still appear here.</p>
      {canManageStaff && <p className="mt-1">{turnBackOnHint(firstName)}</p>}
    </LaneNote>
  );
}

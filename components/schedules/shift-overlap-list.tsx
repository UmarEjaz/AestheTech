"use client";

import { useId, useState, type ReactElement, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

/** Shifts here that overlap shifts at another branch: those described (all of them, or the first hundred in a warning), and how many more. */
export interface ShiftOverlaps { clashes: readonly string[]; more: number }

/** How many show before "Show all": enough to see the problem, short enough to keep the page scannable. */
export const OVERLAPS_SHOWN = 5;

/** Every overlap there is, counting those past the hundred described. */
export const overlapCount = (found: ShiftOverlaps): number => found.clashes.length + found.more;

interface ShiftOverlapListProps {
  found: ShiftOverlaps;
  /** Said after the list, opened in full, when there are more than those described. */
  moreNote: (more: number) => ReactNode;
}

/** The overlaps as a list: the first few, then Show all (which scrolls in place) and Show fewer. */
export function ShiftOverlapList({ found, moreNote }: ShiftOverlapListProps): ReactElement {
  // Opened for this result only: a later one starts short again
  const [openFor, setOpenFor] = useState<ShiftOverlaps | null>(null);
  const showAll = openFor === found;
  const { clashes, more } = found;
  const listId = useId(); // unique, so two lists on one page never share it
  return (
    <div className="space-y-2">
      <ul
        id={listId}
        aria-label="List of overlapping shifts"
        tabIndex={showAll ? 0 : undefined} // scrollable by keyboard once opened
        className={cn("list-disc space-y-1 pl-4", showAll && "max-h-64 overflow-y-auto pr-2")}
      >
        {(showAll ? clashes : clashes.slice(0, OVERLAPS_SHOWN)).map((c, i) => <li key={`${i}:${c}`}>{c}</li>)}
      </ul>
      {showAll && more > 0 && <p>{moreNote(more)}</p>}
      {clashes.length > OVERLAPS_SHOWN && (
        // Stays in place (Show all ↔ Show fewer) so keyboard focus isn't lost
        <Button type="button" variant="link" size="sm" className="h-auto p-0 text-inherit" aria-expanded={showAll} aria-controls={listId} onClick={() => setOpenFor(showAll ? null : found)}>
          {showAll ? "Show fewer" : `Show all ${clashes.length}` /* the ones described here: any past those are counted below */}
        </Button>
      )}
    </div>
  );
}

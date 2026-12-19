import type { ReactElement } from "react";
import Link from "next/link";
import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { StaffNeighbours } from "@/lib/staff-neighbours";

/** "All staff" back link, above the profile. */
export function BackToStaff(): ReactElement {
  return (
    <Link href="/dashboard/staff" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
      <ArrowLeft className="h-4 w-4" /> All staff
    </Link>
  );
}

/**
 * ‹ 3 of 7 ›, on the "All staff" line: steps to the previous or next person in the staff list without going
 * back to it, and shows where this person is in the list. Hovering an arrow says who it goes to.
 */
export function StaffStepper({ neighbours }: { neighbours: StaffNeighbours }): ReactElement {
  return (
    <div className="flex items-center gap-1 text-sm text-muted-foreground">
      <StaffStep neighbours={neighbours} dir="previous" />
      <span className="tabular-nums">
        {neighbours.position.toLocaleString()} of {neighbours.total.toLocaleString()}
      </span>
      <StaffStep neighbours={neighbours} dir="next" />
    </div>
  );
}

function StaffStep({ neighbours, dir }: { neighbours: StaffNeighbours; dir: "previous" | "next" }): ReactElement {
  const to = neighbours[dir];
  const label = dir === "previous" ? "Previous staff member" : "Next staff member";
  const icon = dir === "previous" ? <ChevronLeft className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />;
  if (!to) {
    return (
      <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" disabled aria-label={label}>
        {icon}
      </Button>
    );
  }
  return (
    <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" asChild>
      <Link href={`/dashboard/staff/${to.id}`} aria-label={`${label}: ${to.name}`} title={`${label}: ${to.name}`}>
        {icon}
      </Link>
    </Button>
  );
}

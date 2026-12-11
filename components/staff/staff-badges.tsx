import type { ReactElement } from "react";
import { Badge } from "@/components/ui/badge";

/** A role's name in that role's own colour. */
export function RoleBadge({ label, color }: { label: string; color: string }): ReactElement {
  return (
    <Badge className="border" style={{ backgroundColor: `${color}20`, color, borderColor: `${color}40` }}>
      {label}
    </Badge>
  );
}

/** Marks the signed-in person in a list of people, so they can find themselves at a glance. */
export function YouBadge(): ReactElement {
  return (
    <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-medium">
      You
    </Badge>
  );
}

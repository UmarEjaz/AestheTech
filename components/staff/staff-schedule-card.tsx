"use client";

import { useState, type ReactElement } from "react";
import { useRouter } from "next/navigation";
import { Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { WeekScheduleDialog } from "@/components/schedules/week-schedule-dialog";
import { DAY_NAMES, type SavedShift } from "@/components/schedules/week-schedule-editor";
import { REVEAL_ON_HOVER } from "./reveal-on-hover";
import { formatClockTime } from "@/lib/utils/timezone";

interface StaffScheduleCardProps {
  staffId: string;
  fullName: string;
  /** Their shifts at the branch you're using. */
  shifts: (SavedShift & { id: string })[];
  /** You may change schedules here (and the Schedules module is on). */
  canEdit: boolean;
  /** The branch you're using, where those shifts are: a save goes only there. */
  salonId?: string;
}

/** Their working hours at this branch, with Edit (for those allowed) to set the whole week right here. */
export function StaffScheduleCard({ staffId, fullName, shifts, canEdit, salonId }: StaffScheduleCardProps): ReactElement {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const working = shifts.filter((s) => s.isAvailable);
  return (
    <Card className="group">
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle className="text-base">Working Schedule</CardTitle>
        {canEdit && (
          <Button variant="outline" size="sm" className={`h-8 ${REVEAL_ON_HOVER}`} onClick={() => setEditing(true)}>
            <Pencil className="mr-2 h-4 w-4" /> Edit
          </Button>
        )}
      </CardHeader>
      <CardContent>
        {shifts.length === 0 ? (
          <p className="text-sm text-muted-foreground">No working hours are set, so {fullName} can be booked any time the salon is open.</p>
        ) : working.length === 0 ? (
          <p className="text-sm text-muted-foreground">Not working on any day.</p>
        ) : (
          <div className="space-y-2">
            {working.map((s) => (
              <div key={s.id} className="flex items-center justify-between text-sm">
                <span className="font-medium">{DAY_NAMES[s.dayOfWeek]}</span>
                <span className="text-muted-foreground">{formatClockTime(s.startTime)} – {formatClockTime(s.endTime)}</span>
              </div>
            ))}
          </div>
        )}
      </CardContent>
      {editing && <WeekScheduleDialog target={{ staffId, name: fullName, shifts, salonId }} onClose={() => setEditing(false)} onSaved={() => router.refresh()} />}
    </Card>
  );
}

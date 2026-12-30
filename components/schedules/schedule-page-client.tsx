"use client";

import { useState, type ReactElement } from "react";
import { ShiftType } from "@prisma/client";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CalendarDays, CalendarRange } from "lucide-react";
import { ScheduleWeekView } from "./schedule-week-view";
import { ScheduleMonthView } from "./schedule-month-view";
import { SchedulePDFExportButton } from "./schedule-pdf";
import { ShiftOverlapsBox } from "./shift-overlaps-box";
import type { ShiftOverlaps } from "./shift-overlap-list";

interface Schedule {
  id: string;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  shiftType: ShiftType;
  isAvailable: boolean;
}

interface StaffWithSchedules {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  role: string;
  roleLabel?: string;
  schedules: Schedule[];
}

/** What the Add time off box needs: the branch's timezone. */
export interface TimeOffContext {
  timezone: string;
}

interface SchedulePageClientProps {
  staffWithSchedules: StaffWithSchedules[];
  canManage: boolean;
  salonName: string;
  timezone: string;
  /** Shifts here that overlap shifts at another branch, worked out as the page loaded (null: couldn't be checked). */
  overlaps?: ShiftOverlaps | null;
  timeOff?: TimeOffContext; // set when you may add time off
  salonId?: string; // the branch this page shows: a week is saved only there
}

export function SchedulePageClient({
  staffWithSchedules,
  canManage,
  salonName,
  timezone,
  overlaps = null,
  timeOff,
  salonId,
}: SchedulePageClientProps): ReactElement {
  const [view, setView] = useState<string>("week");

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold">Staff Schedules</h1>
          <p className="text-muted-foreground">
            Manage working hours and availability for all staff members
          </p>
        </div>
        <SchedulePDFExportButton
          staffWithSchedules={staffWithSchedules}
          salonName={salonName}
          timezone={timezone}
        />
      </div>

      <ShiftOverlapsBox found={overlaps} />

      {/* View Tabs */}
      <Tabs value={view} onValueChange={setView}>
        <TabsList>
          <TabsTrigger value="week" className="gap-2">
            <CalendarDays className="h-4 w-4" />
            Week
          </TabsTrigger>
          <TabsTrigger value="month" className="gap-2">
            <CalendarRange className="h-4 w-4" />
            Month
          </TabsTrigger>
        </TabsList>

        <TabsContent value="week" className="mt-4">
          <ScheduleWeekView
            staffWithSchedules={staffWithSchedules}
            canManage={canManage}
            timeOff={timeOff}
            salonId={salonId}
          />
        </TabsContent>

        <TabsContent value="month" className="mt-4">
          <ScheduleMonthView
            staffWithSchedules={staffWithSchedules}
            canManage={canManage}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}

"use client";

import { useState, type ReactElement } from "react";
import { useRouter } from "next/navigation";
import { Clock, Plus, Trash2, Check, X, Copy, Users, CalendarDays, CalendarOff } from "lucide-react";
import { toast } from "sonner";
import { ShiftType } from "@prisma/client";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  deleteSchedule,
  createSchedule,
  updateSchedule,
  copySchedule,
} from "@/lib/actions/schedule";
import { WeekScheduleDialog, type WeekScheduleTarget } from "./week-schedule-dialog";
import { AddTimeOffDialog } from "@/components/staff/add-time-off-dialog";
import type { TimeOffContext } from "./schedule-page-client";
import { formatClockTime } from "@/lib/utils/timezone";
import { orOffline } from "@/lib/types";

const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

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

interface ScheduleWeekViewProps {
  staffWithSchedules: StaffWithSchedules[];
  canManage: boolean;
  timeOff?: TimeOffContext; // set when you may add time off
  salonId?: string; // the branch these shifts are at: a week is saved only there, even after switching branch
}

const SHIFT_COLORS: Record<ShiftType, string> = {
  OPENING: "bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-400",
  CLOSING: "bg-purple-100 text-purple-800 dark:bg-purple-900/30 dark:text-purple-400",
  REGULAR: "bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-400",
  SPLIT: "bg-orange-100 text-orange-800 dark:bg-orange-900/30 dark:text-orange-400",
};

export function ScheduleWeekView({ staffWithSchedules, canManage, timeOff, salonId }: ScheduleWeekViewProps): ReactElement {
  const router = useRouter();
  const [editingSchedule, setEditingSchedule] = useState<{
    staffId: string;
    dayOfWeek: number;
    schedule?: Schedule;
  } | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [copyDialog, setCopyDialog] = useState<{ fromStaffId: string; fromName: string } | null>(null);
  const [copyToStaffId, setCopyToStaffId] = useState<string>("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Whose whole week is being set (the box shows only while this is set)
  const [weekTarget, setWeekTarget] = useState<WeekScheduleTarget | null>(null);
  const [timeOffFor, setTimeOffFor] = useState<StaffWithSchedules | null>(null);

  // Form state
  const [startTime, setStartTime] = useState("09:00");
  const [endTime, setEndTime] = useState("17:00");
  const [shiftType, setShiftType] = useState<ShiftType>(ShiftType.REGULAR);
  // Pending availability for the edit dialog — committed on Save, discarded on close.
  // Avoids the old behaviour where "Mark Off" mutated the server immediately.
  const [pendingIsAvailable, setPendingIsAvailable] = useState(true);

  const getInitials = (firstName: string, lastName: string): string => {
    return `${firstName[0] || ""}${lastName[0] || ""}`.toUpperCase();
  };

  const openEditDialog = (staffId: string, dayOfWeek: number, schedule?: Schedule): void => {
    if (schedule) {
      setStartTime(schedule.startTime);
      setEndTime(schedule.endTime);
      setShiftType(schedule.shiftType);
      setPendingIsAvailable(schedule.isAvailable);
    } else {
      setStartTime("09:00");
      setEndTime("17:00");
      setShiftType(ShiftType.REGULAR);
      setPendingIsAvailable(true);
    }
    setEditingSchedule({ staffId, dayOfWeek, schedule });
  };

  const handleSaveSchedule = async (): Promise<void> => {
    if (!editingSchedule) return;

    setIsSubmitting(true);
    try {
      const data = {
        staffId: editingSchedule.staffId,
        dayOfWeek: editingSchedule.dayOfWeek,
        startTime,
        endTime,
        shiftType,
        isAvailable: pendingIsAvailable,
      };

      let result;
      if (editingSchedule.schedule) {
        result = await orOffline(updateSchedule(editingSchedule.schedule.id, data));
      } else {
        result = await orOffline(createSchedule(data, salonId));
      }

      if (result.success) {
        toast.success(editingSchedule.schedule ? "Schedule updated" : "Schedule created");
        setEditingSchedule(null);
        router.refresh();
      } else {
        toast.error(result.error);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = async (): Promise<void> => {
    if (!deleteId) return;

    const result = await orOffline(deleteSchedule(deleteId));
    if (result.success) {
      toast.success("Schedule deleted");
      setDeleteId(null);
      router.refresh();
    } else {
      toast.error(result.error);
    }
  };


  const handleCopySchedule = async (): Promise<void> => {
    if (!copyDialog || !copyToStaffId) return;

    setIsSubmitting(true);
    try {
      const result = await orOffline(copySchedule(copyDialog.fromStaffId, copyToStaffId, salonId));
      if (result.success) {
        toast.success("Schedule copied successfully");
        setCopyDialog(null);
        setCopyToStaffId("");
        router.refresh();
      } else {
        toast.error(result.error);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const openWeekDialog = (staff: StaffWithSchedules): void =>
    setWeekTarget({ staffId: staff.id, name: `${staff.firstName} ${staff.lastName}`, shifts: staff.schedules, salonId });

  const getSchedulesForDay = (staff: StaffWithSchedules, dayOfWeek: number): Schedule[] => {
    return staff.schedules
      .filter((s) => s.dayOfWeek === dayOfWeek)
      .sort((a, b) => a.startTime.localeCompare(b.startTime));
  };

  return (
    <div className="space-y-6">
      {/* Stats */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center space-x-2">
              <Users className="h-5 w-5 text-purple-600" />
              <div>
                <p className="text-sm font-medium">Total Staff</p>
                <p className="text-2xl font-bold">{staffWithSchedules.length}</p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center space-x-2">
              <Clock className="h-5 w-5 text-blue-600" />
              <div>
                <p className="text-sm font-medium">Total Shifts</p>
                <p className="text-2xl font-bold">
                  {staffWithSchedules.reduce((sum, s) => sum + s.schedules.length, 0)}
                </p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Schedule Grid */}
      <Card>
        <CardHeader>
          <CardTitle>Weekly Schedule</CardTitle>
          <CardDescription>
            Staff working hours for each day of the week
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0 overflow-x-auto">
          <table className="w-full min-w-[800px]">
            <thead>
              <tr className="border-b">
                <th className="p-3 text-left font-medium w-48">Staff</th>
                {DAY_NAMES.map((day, index) => (
                  <th key={index} className="p-3 text-center font-medium min-w-[100px]">
                    {day.slice(0, 3)}
                  </th>
                ))}
                {canManage && <th className="p-3 text-center w-16">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {staffWithSchedules.length === 0 ? (
                <tr>
                  <td colSpan={canManage ? 9 : 8} className="text-center py-12">
                    <Users className="h-12 w-12 mx-auto text-muted-foreground mb-4" />
                    <h3 className="text-lg font-semibold mb-2">No staff members found</h3>
                    <p className="text-muted-foreground">
                      Add staff members to manage their schedules
                    </p>
                  </td>
                </tr>
              ) : (
                staffWithSchedules.map((staff) => (
                  <tr key={staff.id} className="border-b hover:bg-muted/50">
                    <td className="p-3">
                      <div className="flex items-center gap-2">
                        <Avatar className="h-8 w-8">
                          <AvatarFallback className="bg-purple-100 text-purple-600 text-xs">
                            {getInitials(staff.firstName, staff.lastName)}
                          </AvatarFallback>
                        </Avatar>
                        <div>
                          <p className="font-medium text-sm">
                            {staff.firstName} {staff.lastName}
                          </p>
                          <p className="text-xs text-muted-foreground capitalize">
                            {staff.roleLabel || staff.role.toLowerCase().replaceAll("_", " ")}
                          </p>
                        </div>
                      </div>
                    </td>
                    {DAY_NAMES.map((_, dayIndex) => {
                      const daySchedules = getSchedulesForDay(staff, dayIndex);
                      return (
                        <td key={dayIndex} className="p-2 text-center">
                          <div className="space-y-1">
                            {daySchedules.map((schedule) => (
                              <Button
                                type="button"
                                variant="ghost"
                                key={schedule.id}
                                className={`h-auto w-full rounded-md p-2 transition-colors ${
                                  schedule.isAvailable
                                    ? SHIFT_COLORS[schedule.shiftType]
                                    : "bg-gray-100 text-gray-500 dark:bg-gray-800"
                                }`}
                                onClick={() => canManage && openEditDialog(staff.id, dayIndex, schedule)}
                                disabled={!canManage}
                              >
                                <div>
                                  <p className="text-xs font-medium">
                                    {formatClockTime(schedule.startTime)} - {formatClockTime(schedule.endTime)}
                                  </p>
                                  {!schedule.isAvailable && (
                                    <p className="text-xs italic">Off</p>
                                  )}
                                </div>
                              </Button>
                            ))}
                            {canManage && (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-8 w-8 p-0"
                                onClick={() => openEditDialog(staff.id, dayIndex)}
                              >
                                <Plus className="h-4 w-4" />
                              </Button>
                            )}
                          </div>
                        </td>
                      );
                    })}
                    {canManage && (
                      <td className="p-2 text-center">
                        <div className="flex items-center justify-center gap-0.5">
                          <Button variant="ghost" size="sm" className="h-8 w-8 p-0" onClick={() => openWeekDialog(staff)} title="Set week schedule" aria-label={`Set week schedule for ${staff.firstName} ${staff.lastName}`}><CalendarDays className="h-4 w-4" /></Button>
                          <Button variant="ghost" size="sm" className="h-8 w-8 p-0" onClick={() => setCopyDialog({ fromStaffId: staff.id, fromName: `${staff.firstName} ${staff.lastName}` })} title="Copy schedule" aria-label={`Copy ${staff.firstName} ${staff.lastName}'s schedule`}><Copy className="h-4 w-4" /></Button>
                          {timeOff && <Button variant="ghost" size="sm" className="h-8 w-8 p-0" onClick={() => setTimeOffFor(staff)} title="Add time off" aria-label={`Add time off for ${staff.firstName} ${staff.lastName}`}><CalendarOff className="h-4 w-4" /></Button>}
                        </div>
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </CardContent>
      </Card>

      {/* Legend */}
      <Card>
        <CardContent className="p-4">
          <p className="text-sm font-medium mb-2">Shift Types</p>
          <div className="flex flex-wrap gap-2">
            {Object.entries(SHIFT_COLORS).map(([type, color]) => (
              <Badge key={type} className={color}>
                {type.charAt(0) + type.slice(1).toLowerCase()}
              </Badge>
            ))}
            <Badge className="bg-gray-100 text-gray-500 dark:bg-gray-800">
              Day Off
            </Badge>
          </div>
        </CardContent>
      </Card>

      {/* Edit/Create Schedule Dialog */}
      <Dialog open={!!editingSchedule} onOpenChange={() => setEditingSchedule(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {editingSchedule?.schedule ? "Edit Schedule" : "Add Schedule"}
            </DialogTitle>
            <DialogDescription>
              {editingSchedule && DAY_NAMES[editingSchedule.dayOfWeek]}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Start Time</Label>
                <Input
                  type="time"
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label>End Time</Label>
                <Input
                  type="time"
                  value={endTime}
                  onChange={(e) => setEndTime(e.target.value)}
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label>Shift Type</Label>
              <Select value={shiftType} onValueChange={(v) => setShiftType(v as ShiftType)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="OPENING">Opening</SelectItem>
                  <SelectItem value="REGULAR">Regular</SelectItem>
                  <SelectItem value="CLOSING">Closing</SelectItem>
                  <SelectItem value="SPLIT">Split</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {editingSchedule?.schedule &&
              pendingIsAvailable !== editingSchedule.schedule.isAvailable && (
                <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
                  {pendingIsAvailable
                    ? "This shift will be marked available when you save."
                    : "This shift will be marked off when you save."}
                </div>
              )}
          </div>
          <DialogFooter className="flex gap-2">
            {editingSchedule?.schedule && (
              <>
                <Button
                  variant="outline"
                  onClick={() => setPendingIsAvailable((prev) => !prev)}
                >
                  {pendingIsAvailable ? (
                    <>
                      <X className="h-4 w-4 mr-1" /> Mark Off
                    </>
                  ) : (
                    <>
                      <Check className="h-4 w-4 mr-1" /> Mark Available
                    </>
                  )}
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => {
                    setDeleteId(editingSchedule.schedule!.id);
                    setEditingSchedule(null);
                  }}
                >
                  <Trash2 className="h-4 w-4 mr-1" /> Delete
                </Button>
              </>
            )}
            <Button onClick={handleSaveSchedule} disabled={isSubmitting}>
              {isSubmitting ? "Saving..." : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Copy Schedule Dialog */}
      <Dialog open={!!copyDialog} onOpenChange={() => { setCopyDialog(null); setCopyToStaffId(""); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Copy Schedule</DialogTitle>
            <DialogDescription>
              Copy {copyDialog?.fromName}&apos;s schedule to another staff member
            </DialogDescription>
          </DialogHeader>
          <div className="py-4">
            <Label>Copy To</Label>
            <Select value={copyToStaffId} onValueChange={setCopyToStaffId}>
              <SelectTrigger className="mt-2">
                <SelectValue placeholder="Select staff member" />
              </SelectTrigger>
              <SelectContent>
                {staffWithSchedules
                  .filter((s) => s.id !== copyDialog?.fromStaffId)
                  .map((staff) => (
                    <SelectItem key={staff.id} value={staff.id}>
                      {staff.firstName} {staff.lastName}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => { setCopyDialog(null); setCopyToStaffId(""); }}>
              Cancel
            </Button>
            <Button onClick={handleCopySchedule} disabled={!copyToStaffId || isSubmitting}>
              {isSubmitting ? "Copying..." : "Copy Schedule"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Set Week Schedule Dialog */}
      {weekTarget && <WeekScheduleDialog key={weekTarget.staffId} target={weekTarget} onClose={() => setWeekTarget(null)} onSaved={() => router.refresh()} />}
      {timeOff && timeOffFor && <AddTimeOffDialog staffId={timeOffFor.id} personName={timeOffFor.firstName} {...timeOff} onClose={() => setTimeOffFor(null)} onAdded={() => router.refresh()} />}

      {/* Delete Confirmation Dialog */}
      <AlertDialog open={!!deleteId} onOpenChange={() => setDeleteId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Schedule</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete this schedule? This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDelete}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

"use client";

import { useState, type ReactElement } from "react";
import { Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { ShiftType } from "@prisma/client";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { setWeekSchedule } from "@/lib/actions/schedule";
import { DAY_NAMES, dayProblems, shiftsFromWeek, useWeekEditor, type SavedShift } from "./week-schedule-editor";

/** A shift as saved (without its id): the week this editor opened with, so a save never overwrites a newer one. */
const asSaved = ({ dayOfWeek, startTime, endTime, shiftType, isAvailable }: SavedShift): SavedShift => ({ dayOfWeek, startTime, endTime, shiftType, isAvailable });

/** Whose week is being set, and what they have now. */
export interface WeekScheduleTarget {
  staffId: string;
  name: string;
  shifts: SavedShift[];
  /** The branch those shifts are at: saved only there, even if you switch branch meanwhile. */
  salonId?: string;
}

interface WeekScheduleDialogProps {
  /** Render it only while open, so each opening starts from their saved week. */
  target: WeekScheduleTarget;
  onClose: () => void;
  /** After a successful save (e.g. to refresh the page). */
  onSaved: () => void;
}

/** Set a person's whole week of working hours at the branch you're using, replacing what they had. */
export function WeekScheduleDialog({ target, onClose, onSaved }: WeekScheduleDialogProps): ReactElement {
  const editor = useWeekEditor(target.shifts);
  const [was] = useState(() => target.shifts.map(asSaved)); // the week the editor opened with, kept even if the page refreshes meanwhile
  const { week } = editor;
  const [saving, setSaving] = useState(false);
  const problems = dayProblems(week);
  const allOff = shiftsFromWeek(week).length === 0; // can't be saved: see weekScheduleSchema
  // No hours yet (bookable any time): a plain prompt to start, not a warning about something they haven't done
  const startedEmpty = !was.some((s) => s.isAvailable); // the week it opened with, as the editor shows

  async function save(): Promise<void> {
    setSaving(true);
    try {
      const result = await setWeekSchedule({ staffId: target.staffId, schedules: shiftsFromWeek(week), was }, target.salonId); // changed since: not overwritten
      if (!result.success) {
        toast.error(result.error);
        return;
      }
      toast.success(`${target.name}'s working hours saved.`);
      onSaved();
      onClose();
    } catch {
      toast.error(`Couldn't save ${target.name}'s working hours. Check the connection and try again.`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent className="sm:max-w-fit max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Set Week Schedule</DialogTitle>
          <DialogDescription>Set {target.name}&apos;s entire week at once. This replaces {target.name}&apos;s current schedule.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-2">
          <div className="flex justify-end">
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span tabIndex={!week[1].enabled ? 0 : -1}>
                    <Button variant="outline" size="sm" onClick={editor.applyMondayToWeekdays} disabled={!week[1].enabled}>
                      Apply Monday to all weekdays
                    </Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent>{!week[1].enabled ? "Enable Monday first to apply it to other weekdays" : "Copy Monday's shifts to Tuesday through Friday"}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
          {DAY_NAMES.map((day, index) => {
            const entry = week[index];
            return (
              <div key={day} className={`rounded-lg border p-3 ${entry.enabled ? "bg-background" : "bg-muted/50"}`}>
                <div className="flex items-start gap-3">
                  <div className="flex w-24 shrink-0 items-center gap-3 pt-1">
                    <Switch checked={entry.enabled} onCheckedChange={(on) => editor.setDayEnabled(index, on)} aria-label={`Enable ${day}`} />
                    <span className="text-sm font-medium">{day.slice(0, 3)}</span>
                  </div>
                  <div className="min-w-0 flex-1">
                    {entry.enabled ? (
                      <div className="space-y-2">
                        {entry.shifts.map((shift, si) => (
                          <div key={si} className="flex items-center gap-2">
                            <Input type="time" value={shift.startTime} aria-label={`${day} shift ${si + 1} start`} onChange={(e) => editor.updateShift(index, si, { startTime: e.target.value })} className="h-8 w-[120px] text-sm" />
                            <span className="text-xs text-muted-foreground">to</span>
                            <Input type="time" value={shift.endTime} aria-label={`${day} shift ${si + 1} end`} onChange={(e) => editor.updateShift(index, si, { endTime: e.target.value })} className="h-8 w-[120px] text-sm" />
                            <Select value={shift.shiftType} onValueChange={(v) => editor.updateShift(index, si, { shiftType: v as ShiftType })}>
                              <SelectTrigger className="h-8 w-[110px] text-sm" aria-label={`${day} shift ${si + 1} type`}><SelectValue /></SelectTrigger>
                              <SelectContent>
                                <SelectItem value="OPENING">Opening</SelectItem>
                                <SelectItem value="REGULAR">Regular</SelectItem>
                                <SelectItem value="CLOSING">Closing</SelectItem>
                                <SelectItem value="SPLIT">Split</SelectItem>
                              </SelectContent>
                            </Select>
                            <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0 text-destructive hover:text-destructive" onClick={() => editor.removeShift(index, si)} aria-label={`Remove ${day} shift ${si + 1}`}>
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          </div>
                        ))}
                        <Button variant="outline" size="sm" className="h-7 border-dashed text-xs text-primary hover:text-primary" onClick={() => editor.addShift(index)}>
                          <Plus className="mr-1 h-3 w-3" />
                          Add shift
                        </Button>
                        {problems[index] && <p className="mt-1 text-xs text-destructive">{problems[index]}</p>}
                      </div>
                    ) : (
                      <span className="text-sm italic text-muted-foreground">Day off</span>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
          {/* "w-0 min-w-full": a note wraps to the width the days' rows give the dialog, and never widens it */}
          {allOff && startedEmpty && <p className="w-0 min-w-full text-sm text-muted-foreground">Turn on the days {target.name} works to set their availability.</p>}
          {allOff && !startedEmpty && (
            <p role="alert" className="w-0 min-w-full text-sm text-destructive">
              Every day is currently off, so {target.name} can&apos;t receive any bookings. Turn on at least one day. To stop {target.name}&apos;s bookings at this branch, turn off &quot;Takes bookings&quot; on their profile under Staff. For a holiday, add time off.
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button onClick={save} disabled={saving || allOff || problems.some((p) => p !== null)}>{saving ? "Saving..." : "Save Week Schedule"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

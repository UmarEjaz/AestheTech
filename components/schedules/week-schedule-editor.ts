"use client";

import { useState } from "react";
import type { ShiftType } from "@prisma/client";

export const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export interface ShiftEntry {
  startTime: string;
  endTime: string;
  shiftType: ShiftType;
}
export interface DayEntry {
  enabled: boolean;
  shifts: ShiftEntry[];
}
/** A saved shift, as the schedules page and staff profile have them. */
export interface SavedShift {
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  shiftType: ShiftType;
  isAvailable: boolean;
}

const defaultShift = (): ShiftEntry => ({ startTime: "09:00", endTime: "17:00", shiftType: "REGULAR" });

/** The week as the editor shows it. Days marked off (isAvailable false) are left out, so saving doesn't undo them. */
export function weekFromShifts(shifts: SavedShift[]): DayEntry[] {
  return DAY_NAMES.map((_, day) => {
    const own = shifts
      .filter((s) => s.dayOfWeek === day && s.isAvailable)
      .sort((a, b) => a.startTime.localeCompare(b.startTime))
      .map<ShiftEntry>((s) => ({ startTime: s.startTime, endTime: s.endTime, shiftType: s.shiftType }));
    return own.length > 0 ? { enabled: true, shifts: own } : { enabled: false, shifts: [defaultShift()] };
  });
}

/** What gets saved: every shift on a working day. */
export function shiftsFromWeek(week: DayEntry[]): SavedShift[] {
  return week.flatMap((day, dayOfWeek) => (day.enabled ? day.shifts.map((s) => ({ dayOfWeek, ...s, isAvailable: true })) : []));
}

const toMinutes = (t: string): number => {
  const [h, m] = t.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
};

/** Per day: what's wrong with its shifts (a time left empty, an end before its start, or two overlapping), or null. */
export function dayProblems(week: DayEntry[]): (string | null)[] {
  return week.map((day) => {
    if (!day.enabled) return null;
    for (let i = 0; i < day.shifts.length; i++) {
      const a = day.shifts[i];
      if (!a.startTime || !a.endTime) return "Enter a start and end time";
      if (toMinutes(a.endTime) <= toMinutes(a.startTime)) return "End time must be after start time";
      for (let j = i + 1; j < day.shifts.length; j++) {
        const b = day.shifts[j];
        if (toMinutes(a.startTime) < toMinutes(b.endTime) && toMinutes(a.endTime) > toMinutes(b.startTime)) return "Shifts overlap";
      }
    }
    return null;
  });
}

/** The week being edited, and the changes the editor can make to it. */
export interface WeekEditor {
  week: DayEntry[];
  setDayEnabled: (day: number, enabled: boolean) => void;
  addShift: (day: number) => void;
  removeShift: (day: number, shift: number) => void;
  updateShift: (day: number, shift: number, updates: Partial<ShiftEntry>) => void;
  applyMondayToWeekdays: () => void;
}

/** Edit a week, starting from the shifts someone has now. */
export function useWeekEditor(initial: SavedShift[]): WeekEditor {
  const [week, setWeek] = useState<DayEntry[]>(() => weekFromShifts(initial));
  const onDay = (day: number, change: (d: DayEntry) => DayEntry): void => setWeek((prev) => prev.map((d, i) => (i === day ? change(d) : d)));
  return {
    week,
    // Turning a day on with no shifts gives it a default one
    setDayEnabled: (day, enabled) => onDay(day, (d) => ({ enabled, shifts: enabled && d.shifts.length === 0 ? [defaultShift()] : d.shifts })),
    // A day with several shifts can't call any of them "Regular" (the one continuous shift), so they become "Split"
    addShift: (day) =>
      onDay(day, (d) => ({
        ...d,
        shifts: [...d.shifts.map((s) => (s.shiftType === "REGULAR" ? { ...s, shiftType: "SPLIT" as ShiftType } : s)), { ...defaultShift(), shiftType: "SPLIT" }],
      })),
    // Removing the last shift turns the day off; a lone "Split" left behind goes back to "Regular"
    removeShift: (day, index) =>
      onDay(day, (d) => {
        const rest = d.shifts.filter((_, i) => i !== index);
        if (rest.length === 0) return { enabled: false, shifts: [defaultShift()] };
        if (rest.length === 1 && rest[0].shiftType === "SPLIT") return { ...d, shifts: [{ ...rest[0], shiftType: "REGULAR" }] };
        return { ...d, shifts: rest };
      }),
    updateShift: (day, index, updates) => onDay(day, (d) => ({ ...d, shifts: d.shifts.map((s, i) => (i === index ? { ...s, ...updates } : s)) })),
    applyMondayToWeekdays: () =>
      setWeek((prev) => prev.map((d, i) => (i >= 1 && i <= 5 ? { enabled: prev[1].enabled, shifts: prev[1].shifts.map((s) => ({ ...s })) } : d))),
  };
}

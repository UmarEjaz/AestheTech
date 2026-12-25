import { z } from "zod";
import { ShiftType } from "@prisma/client";

// Time format validation (HH:mm)
const timeRegex = /^([01]\d|2[0-3]):([0-5]\d)$/;

// Schema for creating/updating a schedule
export const scheduleSchema = z.object({
  staffId: z.string().min(1, "Staff member is required"),
  dayOfWeek: z
    .number()
    .int()
    .min(0, "Day must be between 0 (Sunday) and 6 (Saturday)")
    .max(6, "Day must be between 0 (Sunday) and 6 (Saturday)"),
  startTime: z
    .string()
    .regex(timeRegex, "Start time must be in HH:mm format"),
  endTime: z
    .string()
    .regex(timeRegex, "End time must be in HH:mm format"),
  shiftType: z.nativeEnum(ShiftType).default(ShiftType.REGULAR),
  isAvailable: z.boolean().default(true),
}).refine(
  (data) => {
    const start = data.startTime.split(":").map(Number);
    const end = data.endTime.split(":").map(Number);
    const startMinutes = start[0] * 60 + start[1];
    const endMinutes = end[0] * 60 + end[1];
    return endMinutes > startMinutes;
  },
  {
    message: "End time must be after start time",
    path: ["endTime"],
  }
);

/**
 * Can someone with these schedule permissions ([add, change, remove]) save anything in the week editor, given how
 * many days of the week already have a shift (worked or marked Off)? A first week needs "add". Once there are shifts,
 * every save keeps one of them (a week can't be all days off), which needs "change", or swaps them all for days that
 * have none, which needs "add" and "remove" and a free day. So "remove" alone, or "add" alone, can't.
 */
export function canSaveWeek(daysWithShifts: number, [add, change, remove]: readonly boolean[]): boolean {
  return daysWithShifts > 0 ? change || (add && remove && daysWithShifts < 7) : add;
}

/** Refusing a week with no working day left (the week editor, or the last shift turned off or removed). */
export const ALL_DAYS_OFF_MESSAGE =
  'Every day would be off, so this person couldn\'t receive any bookings. Turn on at least one day. To stop bookings at this branch, turn off "Takes bookings" on their staff profile. For a holiday, add time off.';
/** Refusing to remove someone's last working shift, which would leave "no hours set": bookable any time. */
export const LAST_SHIFT_MESSAGE =
  'This is their last working shift at this branch. Removing it would make them bookable whenever the salon is open. Change their working hours instead. To stop bookings at this branch, turn off "Takes bookings" on their staff profile. For a holiday, add time off.';

// Schema for bulk schedule creation (week template)
const weekShift = z.object({
  dayOfWeek: z.number().int().min(0).max(6),
  startTime: z.string().regex(timeRegex),
  endTime: z.string().regex(timeRegex),
  shiftType: z.nativeEnum(ShiftType).default(ShiftType.REGULAR),
  isAvailable: z.boolean().default(true),
});

export const weekScheduleSchema = z.object({
  staffId: z.string().min(1, "Staff member is required"),
  schedules: z.array(weekShift).max(100),
  /** Their week here as the editor opened with it: if it's changed since, nothing is saved (someone else's change kept). */
  was: z.array(weekShift).max(1000).optional(), // however many rows they had: only compared, never saved
}).refine((week) => week.schedules.some((s) => s.isAvailable), {
  // A week with no working day would leave them bookable any time (no rows: "no hours set") or never (every row
  // off), neither of which is what an empty week looks like it means. Bookings and holidays have their own controls
  message: ALL_DAYS_OFF_MESSAGE,
});

// Schema for schedule search/filter
export const scheduleSearchSchema = z.object({
  staffId: z.string().optional(),
  dayOfWeek: z.number().int().min(0).max(6).optional(),
  shiftType: z.nativeEnum(ShiftType).optional(),
});

// Types
export type ScheduleFormData = z.infer<typeof scheduleSchema>;
export type WeekScheduleFormData = z.infer<typeof weekScheduleSchema>;
export type ScheduleSearchParams = z.input<typeof scheduleSearchSchema>;

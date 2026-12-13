import { TZDate } from "@date-fns/tz";
import { format, startOfDay, endOfDay, startOfWeek, endOfWeek, startOfMonth, endOfMonth } from "date-fns";

/** Returns "now" in the salon's timezone as a TZDate. */
export function getNow(tz: string): TZDate {
  return new TZDate(new Date(), tz);
}

/** Wraps a UTC Date for display in the salon timezone. */
export function toSalonTz(date: Date | string, tz: string): TZDate {
  return new TZDate(new Date(date), tz);
}

/** Formats a UTC date in the salon timezone using date-fns format tokens. */
export function formatInTz(date: Date | string, pattern: string, tz: string): string {
  return format(toSalonTz(date, tz), pattern);
}

/**
 * Compact "start–end" label in the salon timezone, dropping ":00" on whole hours and sharing the
 * meridiem when both ends fall in the same half of the day. Examples:
 *   "10–10:30 AM", "9:20–9:40 AM", "11:30 AM–12:30 PM".
 */
export function formatTimeRangeInTz(
  start: Date | string,
  end: Date | string,
  tz: string
): string {
  const startMer = formatInTz(start, "a", tz);
  const endMer = formatInTz(end, "a", tz);
  const startWholeHour = formatInTz(start, "mm", tz) === "00";
  const endWholeHour = formatInTz(end, "mm", tz) === "00";
  const startNoMer = formatInTz(start, startWholeHour ? "h" : "h:mm", tz);
  const startFull = formatInTz(start, startWholeHour ? "h a" : "h:mm a", tz);
  const endFull = formatInTz(end, endWholeHour ? "h a" : "h:mm a", tz);
  // Same meridiem → show it once at the end ("10–10:30 AM"); otherwise show both.
  return startMer === endMer ? `${startNoMer}–${endFull}` : `${startFull}–${endFull}`;
}

/**
 * Formats a date-only (@db.Date) field for display.
 * Unlike formatInTz, this does NOT apply timezone conversion — because
 * date-only fields represent a calendar date, not a point in time.
 * Prisma returns @db.Date as midnight UTC; converting to a timezone would
 * shift the displayed date by ±1 day.
 */
export function formatDateOnly(date: Date | string, pattern: string): string {
  const d = new Date(date);
  const utcDate = new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return format(utcDate, pattern);
}

/**
 * Returns today's start/end as UTC Dates for Prisma queries,
 * based on the salon timezone.
 */
export function getTodayRange(tz: string): { start: Date; end: Date } {
  const now = getNow(tz);
  const start = startOfDay(now);
  const end = endOfDay(now);
  // Convert TZDate boundaries back to plain UTC Date for Prisma
  return { start: new Date(start.toISOString()), end: new Date(end.toISOString()) };
}

/** Returns this week's start/end as UTC Dates for Prisma queries. */
export function getWeekRange(tz: string): { start: Date; end: Date } {
  const now = getNow(tz);
  const start = startOfWeek(now, { weekStartsOn: 1 });
  const end = endOfWeek(now, { weekStartsOn: 1 });
  return { start: new Date(start.toISOString()), end: new Date(end.toISOString()) };
}

/** Returns this month's start/end as UTC Dates for Prisma queries. */
export function getMonthRange(tz: string): { start: Date; end: Date } {
  const now = getNow(tz);
  const start = startOfMonth(now);
  const end = endOfMonth(now);
  return { start: new Date(start.toISOString()), end: new Date(end.toISOString()) };
}

/** The moment a salon-calendar day ("yyyy-MM-dd"), or the day `plusDays` after it, starts in the salon's timezone. */
export function dayStartInTz(day: string, tz: string, plusDays = 0): Date {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(new TZDate(y, m - 1, d + plusDays, tz).getTime());
}

/** A wall-clock "HH:mm" (a shift's start or end) as "9:00 AM": the same in every timezone, so none is applied. */
export function formatClockTime(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${hour12}:${String(m).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`;
}

/** A walk-in starts now, to the whole minute (seconds dropped), like any time picked for a booking. */
export function walkInStart(now: Date = new Date()): Date {
  return new Date(Math.floor(now.getTime() / 60_000) * 60_000);
}

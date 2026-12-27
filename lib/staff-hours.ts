import "server-only";
import { TZDate } from "@date-fns/tz";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { formatInTz } from "@/lib/utils/timezone";
import { sameOrganizationAs } from "@/lib/org-scope";
import type { Segment } from "@/lib/appointment-segments";

/**
 * Staff working hours: the weekly schedule each person has at a branch (Schedules page), and the days they're
 * off (time off). Every booking path (new, edit, reschedule, drag, reassign, recurring) checks a booking against
 * these, so nobody is booked while they aren't working. Someone with no schedule at the branch at all has no
 * weekly hours set, and isn't limited by them; time off applies to everyone.
 */
type Shift = { dayOfWeek: number; startMin: number; endMin: number };
/** Whole days off, as "yyyy-MM-dd" in the salon's calendar, first and last included. */
type DaysOff = { from: string; to: string; reason: string | null };
export interface StaffHours {
  /** staffId → their working shifts at the branch. Not listed = no schedule set there (no limit). */
  shifts: Map<string, Shift[]>;
  /** staffId → their time off from today on. */
  off: Map<string, DaysOff[]>;
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const dayKey = (d: Date): string => d.toISOString().slice(0, 10); // a @db.Date (midnight UTC) as "yyyy-MM-dd"
/** The salon-calendar day an instant falls on, as "yyyy-MM-dd". */
const salonDay = (ms: number, tz: string): string => {
  const d = new TZDate(ms, tz);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const toMin = (hhmm: string): number => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};

/**
 * Two queries for everyone asked about: weekly hours here (days marked unavailable count as not working), and
 * time off from two days back on. Time off belongs to the person, so it counts at every branch they work at.
 */
export async function loadStaffHours(salonId: string, staffIds: string[], fromMs = Date.now(), db: Prisma.TransactionClient = prisma): Promise<StaffHours> {
  const hours: StaffHours = { shifts: new Map(), off: new Map() };
  if (staffIds.length === 0) return hours;
  const ids = [...new Set(staffIds)];
  const [rows, offRows] = await Promise.all([
    db.schedule.findMany({
      where: { salonId, staffId: { in: ids } },
      select: { staffId: true, dayOfWeek: true, startTime: true, endTime: true, isAvailable: true },
    }),
    // From two days before today (or before the earliest moment asked about, when that's earlier: editing a
    // past booking). A day off is stored as midnight UTC, so this keeps that salon day in every timezone (from
    // UTC−12 to UTC+14), even late in the evening west of UTC
    db.timeOff.findMany({
      where: { staffId: { in: ids }, endDate: { gte: new Date(Math.min(fromMs, Date.now()) - 2 * 86_400_000) }, salon: sameOrganizationAs(salonId) },
      select: { staffId: true, startDate: true, endDate: true, reason: true },
    }),
  ]);
  for (const r of rows) {
    const shifts = hours.shifts.get(r.staffId) ?? [];
    if (r.isAvailable) shifts.push({ dayOfWeek: r.dayOfWeek, startMin: toMin(r.startTime), endMin: toMin(r.endTime) });
    hours.shifts.set(r.staffId, shifts);
  }
  for (const shifts of hours.shifts.values()) shifts.sort((a, b) => a.startMin - b.startMin);
  for (const r of offRows) hours.off.set(r.staffId, [...(hours.off.get(r.staffId) ?? []), { from: dayKey(r.startDate), to: dayKey(r.endDate), reason: r.reason }]);
  return hours;
}

/** Their time off touching any day this slice falls on (a late slice can run past midnight), if any. */
function dayOff(hours: StaffHours, seg: Segment, tz: string): DaysOff | null {
  const first = salonDay(seg.startMs, tz);
  const last = salonDay(Math.max(seg.startMs, seg.endMs - 1), tz);
  return hours.off.get(seg.staffId)?.find((o) => o.from <= last && first <= o.to) ?? null;
}

/**
 * Is this slice inside the person's hours that day, in the salon's time, and not on a day off? Back-to-back
 * shifts count as one.
 */
export function worksDuring(hours: StaffHours, seg: Segment, tz: string): boolean {
  if (dayOff(hours, seg, tz)) return false;
  const shifts = hours.shifts.get(seg.staffId);
  if (!shifts) return true;
  // Compared as real moments, not clock readings: on a night the clocks change, a 01:30 start for two hours
  // really ends at 04:30 (or 02:30); and seconds count (a walk-in at 11:30:45 for 30 minutes ends after 12:00)
  const start = new TZDate(seg.startMs, tz);
  const [y, m, d, day] = [start.getFullYear(), start.getMonth(), start.getDate(), start.getDay()];
  const at = (min: number): number => new TZDate(y, m, d, Math.floor(min / 60), min % 60, tz).getTime();
  let covered = seg.startMs;
  for (const s of shifts) {
    if (s.dayOfWeek !== day || at(s.startMin) > covered || at(s.endMin) <= covered) continue;
    covered = at(s.endMin);
    if (covered >= seg.endMs) return true;
  }
  return false;
}

/** The first slice whose person isn't working then, or null when everyone is. */
export function firstOffHours(hours: StaffHours, segs: Segment[], tz: string): Segment | null {
  return segs.find((s) => !worksDuring(hours, s, tz)) ?? null;
}

const clock = (min: number): string => {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};

/** "works 9:00 AM–5:00 PM on Thursdays" / "doesn't work on Thursdays", for the day a slice falls on. */
export function hoursThatDay(hours: StaffHours, seg: Segment, tz: string): string {
  const day = new TZDate(seg.startMs, tz).getDay();
  const shifts = (hours.shifts.get(seg.staffId) ?? []).filter((s) => s.dayOfWeek === day);
  if (shifts.length === 0) return `doesn't work on ${DAYS[day]}s`;
  return `works ${shifts.map((s) => `${clock(s.startMin)}–${clock(s.endMin)}`).join(" and ")} on ${DAYS[day]}s`;
}

/**
 * Why this booking can't go ahead because someone isn't working then, naming them and their hours that day,
 * or null when everyone is working.
 */
export async function offHoursRefusal(hours: StaffHours, segs: Segment[], tz: string): Promise<string | null> {
  const off = firstOffHours(hours, segs, tz);
  if (!off) return null;
  return offHoursMessage(await fullName(off.staffId), hours, off, tz);
}

const fullName = async (staffId: string, db: Prisma.TransactionClient = prisma): Promise<string> => {
  const user = await db.user.findUnique({ where: { id: staffId }, select: { firstName: true, lastName: true } });
  return user ? `${user.firstName} ${user.lastName}` : "This staff member";
};

/** Why `name` can't take this slice: their day off (not why: that's for those who may see their time off), or their hours that day. */
function offHoursMessage(name: string, hours: StaffHours, off: Segment, tz: string): string {
  const away = dayOff(hours, off, tz);
  // Name the day off itself: a slice that starts the evening before runs into it
  if (away) return `${name} is off on ${formatInTz(new Date(salonDay(off.startMs, tz) >= away.from ? off.startMs : off.endMs - 1), "EEE d MMM", tz)}.`;
  return `${name} isn't working at that time (${name.split(" ")[0]} ${hoursThatDay(hours, off, tz)}).`;
}

/**
 * The check every booking write runs: loads the salon's timezone and the people's hours, and says why not if
 * someone isn't working then. Slices in `unchanged` (an edit that keeps a person at the same time) aren't
 * re-checked, so a booking made before their hours were set can still be edited in other ways.
 */
export async function staffHoursRefusal(salonId: string, segs: Segment[], unchanged: Segment[] = []): Promise<string | null> {
  const fresh = changedSlices(segs, unchanged);
  if (fresh.length === 0) return null;
  const [settings, hours] = await Promise.all([
    prisma.settings.findFirst({ where: { salonId }, select: { timezone: true } }),
    loadStaffHours(salonId, fresh.map((s) => s.staffId), Math.min(...fresh.map((s) => s.startMs))),
  ]);
  return offHoursRefusal(hours, fresh, settings?.timezone || "UTC");
}

/** The slices of a booking a change gives a new person or time (the rest stay as they were, and aren't checked again). */
export const changedSlices = (segs: Segment[], unchanged: Segment[] = []): Segment[] =>
  segs.filter((s) => !unchanged.some((u) => u.staffId === s.staffId && u.startMs === s.startMs && u.endMs === s.endMs));

/**
 * Reopening a cancelled or no-show booking: refused if someone on it is off that day. Their weekly hours aren't
 * checked again: the booking was already theirs, like an edit that keeps them at the same time.
 */
export async function timeOffRefusal(salonId: string, segs: Segment[], db: Prisma.TransactionClient = prisma): Promise<string | null> {
  return refusalIn(salonId, segs, db, false);
}

/**
 * Read through `db` (inside a booking's save): someone off then, or, with `hoursToo`, not working then by their
 * weekly hours, as staffHoursRefusal checks before the save. Null when everyone can take their slice.
 */
export async function refusalIn(salonId: string, segs: Segment[], db: Prisma.TransactionClient, hoursToo: boolean): Promise<string | null> {
  if (segs.length === 0) return null;
  const [settings, hours] = await Promise.all([
    db.settings.findFirst({ where: { salonId }, select: { timezone: true } }),
    loadStaffHours(salonId, segs.map((s) => s.staffId), Math.min(...segs.map((s) => s.startMs)), db),
  ]);
  const tz = settings?.timezone || "UTC";
  const away = segs.find((s) => (hoursToo ? !worksDuring(hours, s, tz) : dayOff(hours, s, tz)));
  return away ? offHoursMessage(await fullName(away.staffId, db), hours, away, tz) : null;
}

/** Is `staffId` working for the whole of [startMs, endMs)? */
export interface WorksCheck {
  /** Is the person working for the whole of [startMs, endMs)? */
  (staffId: string, startMs: number, endMs: number): Promise<boolean>;
  /** Why not, in the same words a single booking uses (null when they are working then). */
  why: (staffId: string, startMs: number, endMs: number) => Promise<string | null>;
}

/**
 * A working-hours check for one branch that loads its timezone and each person's hours once, on first use,
 * for the rest of one action — a recurring series checks many dates against the same people. `bufferMinutes`:
 * the tidy-up time at the end of each window checked, which may run past the end of their shift (only the
 * service itself must fit their hours; the buffer still keeps other bookings away).
 */
export function worksCheckFor(salonId: string, bufferMinutes = 0): WorksCheck {
  const served = (startMs: number, endMs: number): number => Math.max(startMs, endMs - bufferMinutes * 60_000);
  let tz: Promise<string> | null = null;
  // Each person's hours, and how far back their time off was read (a check reaching further back reloads them)
  const byStaff = new Map<string, { fromMs: number; hours: Promise<StaffHours> }>();
  const names = new Map<string, Promise<string>>();
  const load = (staffId: string, startMs: number): Promise<[StaffHours, string]> => {
    tz ??= prisma.settings.findFirst({ where: { salonId }, select: { timezone: true } }).then((s) => s?.timezone || "UTC");
    const fromMs = Math.min(startMs, Date.now()), had = byStaff.get(staffId); // checks from today on all read from today
    const entry = had && had.fromMs <= fromMs ? had : { fromMs, hours: loadStaffHours(salonId, [staffId], fromMs) };
    byStaff.set(staffId, entry);
    return Promise.all([entry.hours, tz]);
  };
  const works = (async (staffId, startMs, endMs) => {
    const [hours, zone] = await load(staffId, startMs);
    return worksDuring(hours, { staffId, startMs, endMs: served(startMs, endMs) }, zone);
  }) as WorksCheck;
  works.why = async (staffId, startMs, endMs): Promise<string | null> => {
    const [hours, zone] = await load(staffId, startMs);
    const seg = { staffId, startMs, endMs: served(startMs, endMs) };
    if (worksDuring(hours, seg, zone)) return null;
    if (!names.has(staffId)) names.set(staffId, fullName(staffId));
    return offHoursMessage(await names.get(staffId)!, hours, seg, zone);
  };
  return works;
}

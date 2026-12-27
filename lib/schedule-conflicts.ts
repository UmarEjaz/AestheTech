import "server-only";
import type { SeesSchedulesAt } from "@/lib/schedule-visibility";
import type { Prisma } from "@prisma/client";
import { TZDate } from "@date-fns/tz";
import { sameOrganizationAs } from "@/lib/org-scope";

// Overlap rules for staff shifts. One person can't work two shifts at once, at any branch, so these look
// at all of the person's shifts, not only the current branch's.

export const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function timeToMinutes(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

/**
 * Lock one person's shifts until the transaction ends, so two saves for them (say, managers at two branches
 * at once) run one after the other: the second waits, then sees the first one's shifts. Take it FIRST in a
 * transaction, before reading or deleting any of their shifts, or two saves can deadlock or act on a stale
 * copy. Taking it again later in the same transaction is harmless.
 */
export async function lockStaffSchedule(tx: Prisma.TransactionClient, staffId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"staff-schedule"}), hashtext(${staffId}))`;
}

/**
 * For a change to when someone works (their shifts, or time off): their shift lock, then their account row written.
 * A booking being saved for them holds that row (holdStaffAtBranch), so this waits for it to finish, or, landing
 * first, makes the booking wait and then check the new hours (a strict save is stopped and tried again).
 */
export async function lockStaffHours(tx: Prisma.TransactionClient, staffId: string): Promise<void> {
  await lockStaffSchedule(tx, staffId);
  await tx.$executeRaw`UPDATE users SET "updatedAt" = now() WHERE id = ${staffId}`;
}

interface WeeklyShift {
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  tz: string; // its branch's timezone: shifts are set in local time
}

const DAY_MS = 86_400_000;
/** When this weekly shift really happens, on each of its days in the year from `from` (a day either side too). */
function occurrences(shift: WeeklyShift, from: Date): [number, number][] {
  const [sh, sm] = shift.startTime.split(":").map(Number);
  const [eh, em] = shift.endTime.split(":").map(Number);
  const out: [number, number][] = [];
  for (let d = -1; d <= 372; d++) {
    const day = new Date(from.getTime() + d * DAY_MS);
    if (day.getUTCDay() !== shift.dayOfWeek) continue;
    const [y, m, date] = [day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()];
    out.push([new TZDate(y, m, date, sh, sm, shift.tz).getTime(), new TZDate(y, m, date, eh, em, shift.tz).getTime()]);
  }
  return out;
}

/**
 * Do two weekly shifts overlap? At branches in one timezone, by their clock times. Across timezones (Monday
 * 09:00 in Karachi is 04:00 in London), by when they really happen, week by week through the coming year, so
 * clock changes on different dates in the two places are counted.
 */
export function weeklyShiftsOverlap(a: WeeklyShift, b: WeeklyShift, from: Date = new Date()): boolean {
  if (a.tz === b.tz) return a.dayOfWeek === b.dayOfWeek && timeToMinutes(a.startTime) < timeToMinutes(b.endTime) && timeToMinutes(a.endTime) > timeToMinutes(b.startTime);
  const bs = occurrences(b, from);
  return occurrences(a, from).some(([s, e]) => bs.some(([os, oe]) => s < oe && e > os));
}

/**
 * Check for schedule time overlap — accepts a Prisma transaction client for atomic operations. Takes the
 * person's lock (above) too, in case the caller hasn't. `salonId`: the branch of the shift being saved;
 * `isAvailable`: whether it's a working shift. At the same branch no two shifts may overlap at all; across
 * branches only two working shifts clash (a shift marked "Off" isn't work). Turning an "Off" shift back on is a
 * save with `isAvailable` true, so it's checked then. A clash at another branch says which (`at`): the caller decides,
 * once its save has ended, whether the person may see that branch's day and hours (`overlapRefusal`).
 */
export async function checkScheduleConflictTx(
  tx: Prisma.TransactionClient,
  salonId: string,
  staffId: string,
  dayOfWeek: number,
  startTime: string,
  endTime: string,
  excludeId?: string,
  isAvailable = true
): Promise<{ hasConflict: boolean; conflictWith?: string; at?: string }> {
  await lockStaffHours(tx, staffId);
  const here = await tx.settings.findUnique({ where: { salonId }, select: { timezone: true } });
  const saving = { dayOfWeek, startTime, endTime, tz: here?.timezone || "UTC" };

  // Every day of the week: in another timezone, a shift on another day can still be at the same moment
  const existing = await tx.schedule.findMany({
    where: { staffId, ...(excludeId && { id: { not: excludeId } }) },
    include: { salon: { select: { name: true, settings: { select: { timezone: true } } } } },
  });

  for (const schedule of existing) {
    if (schedule.salonId !== salonId && !(isAvailable && schedule.isAvailable)) continue;
    const tz = schedule.salon.settings?.timezone || "UTC";
    if (weeklyShiftsOverlap(saving, { ...schedule, tz })) {
      const clock = tz === saving.tz ? "" : ` (${schedule.salon.name} time)`;
      return {
        hasConflict: true,
        conflictWith: `${schedule.startTime} - ${schedule.endTime}${clock} on ${DAY_NAMES[schedule.dayOfWeek]} at ${schedule.salon.name}`,
        ...(schedule.salonId !== salonId && { at: schedule.salonId }),
      };
    }
  }

  return { hasConflict: false };
}

/**
 * Each working shift of branch `salonId`'s people that overlaps one of theirs at another branch, with this branch
 * on timezone `tz` (its own, or one it is about to change to): none when nothing overlaps; past the first `max`
 * (a hundred unless asked), only how many more. With `except` (its current timezone), only those that don't overlap already: what a change adds. Saving shifts refuses overlaps, so these come from a timezone change here or there; the
 * Schedules page lists them, and Settings asks before a change makes more. Bookings stay safe: they're checked on their own.
 * `describes`: at which branches the reader may see the schedules (none unless given); a shift elsewhere is described only there (elsewhere,
 * one line per shift here, saying only that one of theirs at another branch overlaps: so a count is of lines, not pairs).
 */
export async function shiftsOverlappingElsewhere(
  db: Prisma.TransactionClient, salonId: string, tz: string,
  { from = new Date(), except, max = 100, describes = async (): Promise<boolean> => false }: { from?: Date; except?: string; max?: number; describes?: (salonId: string) => Promise<boolean> } = {},
): Promise<{ clashes: string[]; more: number }> {
  const here = await db.schedule.findMany({ where: { salonId, isAvailable: true }, include: { staff: { select: { firstName: true, lastName: true, email: true } } } });
  if (here.length === 0) return { clashes: [], more: 0 };
  const elsewhere = await db.schedule.findMany({
    where: { staffId: { in: [...new Set(here.map((s) => s.staffId))] }, salonId: { not: salonId }, isAvailable: true, salon: { ...sameOrganizationAs(salonId), isActive: true } },
    include: { salon: { select: { name: true, settings: { select: { timezone: true } } } } },
  });
  const theirs = new Map<string, typeof elsewhere>(); // each person's shifts elsewhere, so each shift here is compared with theirs only
  for (const b of elsewhere) theirs.set(b.staffId, [...(theirs.get(b.staffId) ?? []), b]);
  // A name two people here share gets their email too, so the two lines can be told apart
  // (compared ignoring capitals and extra spaces, as a reader would)
  const sameAs = (a: (typeof here)[number]): string => `${a.staff.firstName} ${a.staff.lastName}`.trim().replace(/\s+/g, " ").toLowerCase();
  const idsByName = new Map<string, Set<string>>();
  for (const a of here) idsByName.set(sameAs(a), (idsByName.get(sameAs(a)) ?? new Set()).add(a.staffId));
  const who = (a: (typeof here)[number]): string => {
    const name = `${a.staff.firstName} ${a.staff.lastName}`;
    return idsByName.get(sameAs(a))!.size > 1 ? `${name} (${a.staff.email})` : name;
  };
  const clashes: string[] = [];
  const hiddenFor = new Set<string>(); // shifts here already listed as overlapping one at a branch the reader can't see
  for (const a of here) {
    for (const b of theirs.get(a.staffId) ?? []) {
      const theirTz = b.salon.settings?.timezone || "UTC";
      const there = { ...b, tz: theirTz };
      if (weeklyShiftsOverlap({ ...a, tz }, there, from) && !(except && weeklyShiftsOverlap({ ...a, tz: except }, there, from))) {
        // A branch whose schedules the reader can't see: only that one of theirs there overlaps, once per shift here
        if (!(await describes(b.salonId).catch((): boolean => false))) { // not known: the safe version, still listed
          if (!hiddenFor.has(a.id)) clashes.push(`${who(a)}'s ${DAY_NAMES[a.dayOfWeek]} ${a.startTime}–${a.endTime} shift here overlaps one of their shifts at another branch.`);
          hiddenFor.add(a.id);
          continue;
        }
        const clock = theirTz === tz ? "" : ` (${b.salon.name} time)`;
        clashes.push(`${who(a)}'s ${DAY_NAMES[a.dayOfWeek]} ${a.startTime}–${a.endTime} shift here overlaps their ${DAY_NAMES[b.dayOfWeek]} ${b.startTime}–${b.endTime} shift at ${b.salon.name}${clock}.`);
      }
    }
  }
  // Every one (each pair of shifts once, or each shift here once for a branch not described; two people with the same
  // name and hours are both listed), for the lists;
  // `max` caps a warning's reply so it stays small (with how many more); the Schedules page asks for all of them
  return { clashes: clashes.slice(0, max), more: Math.max(0, clashes.length - max) };
}

/**
 * A normal refusal of a schedule save (not a fault): its message is safe to show to anyone. One about a shift at another
 * branch (`elsewhere.at`) says only "at another branch"; `elsewhere.full` gives its day and hours, for those who may see them.
 */
export class ScheduleRefusal extends Error {
  constructor(message: string, readonly elsewhere?: { at: string; full: string }) {
    super(message);
  }
}

/** A refusal for an overlap: `${lead} (${what it overlaps})${end}`, giving another branch's day and hours only to those who may see them (`refusalText`). */
export function overlapRefusal(lead: string, conflict: { conflictWith?: string; at?: string }, end = ""): ScheduleRefusal {
  const full = `${lead} (${conflict.conflictWith})${end}`;
  return conflict.at ? new ScheduleRefusal(`${lead} at another branch${end}`, { at: conflict.at, full }) : new ScheduleRefusal(full);
}

/** What to tell this person, worked out after the save has ended (not while it holds their lock). If that check fails: the safe version. */
export async function refusalText(refusal: ScheduleRefusal, sees: SeesSchedulesAt): Promise<string> {
  if (!refusal.elsewhere) return refusal.message;
  return (await sees(refusal.elsewhere.at).catch((): boolean => false)) ? refusal.elsewhere.full : refusal.message;
}

/**
 * For the bulk paths (set a week, copy a week), called inside the transaction after taking the person's lock
 * and then removing this branch's shifts for them: anything they still overlap is a shift at another branch.
 */
export async function assertNoClashElsewhere(
  tx: Prisma.TransactionClient,
  salonId: string,
  staffId: string,
  shifts: ReadonlyArray<{ dayOfWeek: number; startTime: string; endTime: string; isAvailable?: boolean }>
): Promise<void> {
  for (const shift of shifts) {
    const conflict = await checkScheduleConflictTx(tx, salonId, staffId, shift.dayOfWeek, shift.startTime, shift.endTime, undefined, shift.isAvailable ?? true);
    if (conflict.hasConflict) {
      throw overlapRefusal("This overlaps a shift they already have", conflict, ".");
    }
  }
}

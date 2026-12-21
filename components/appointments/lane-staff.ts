import type { AppointmentListItem } from "@/lib/actions/appointment";
import type { ActionResult, DaysOff } from "@/lib/types";

export type { DaysOff };

/** A lane in the staff calendar. `closed` = they still have bookings here but can't take new ones. */
export interface LaneStaff {
  id: string;
  firstName: string;
  lastName: string;
  closed?: boolean;
  daysOff?: DaysOff[];
}

/** Their time off covering this salon-calendar day ("yyyy-MM-dd"), if any. */
export function offOn(staff: LaneStaff, dayKey: string): DaysOff | null {
  return staff.daysOff?.find((o) => o.from <= dayKey && dayKey <= o.to) ?? null;
}

/** The time off loaded for the days in view; `from`–`to` are the first and last day shown ("yyyy-MM-dd", salon calendar). */
export interface TimeOffInView { from: string; to: string; byStaff: Record<string, DaysOff[]> }

/**
 * Each person with their time off on the days in view as just loaded (so time off removed meanwhile stops blocking
 * those days, past days included), keeping what they came with for other days. When it couldn't be loaded
 * (`null`): what they came with.
 */
export function withDaysOff(staff: LaneStaff[], inView: TimeOffInView | null): LaneStaff[] {
  if (!inView) return staff;
  return staff.map((s) => {
    const other = (s.daysOff ?? []).filter((h) => h.to < inView.from || h.from > inView.to);
    const had = s.daysOff ?? [], loaded = (inView.byStaff[s.id] ?? []).filter((o) => !other.some((h) => h.from === o.from && h.to === o.to));
    const next = [...other, ...loaded], same = (a: DaysOff, b: DaysOff): boolean => a.from === b.from && a.to === b.to && a.reason === b.reason && a.addedBy === b.addedBy;
    return next.length === had.length && next.every((d) => had.some((h) => same(h, d))) ? s : { ...s, daysOff: next }; // unchanged: the same person, so nothing re-renders
  });
}

/** The time off on the days `from`–`to`, or `null` when it couldn't be loaded (the lanes still show; the calendar says so). */
export async function laneTimeOff(load: Promise<ActionResult<Record<string, DaysOff[]>>>, from: string, to: string): Promise<TimeOffInView | null> {
  const result = await load.catch(() => null);
  return result?.success ? { from, to, byStaff: result.data } : null;
}

/**
 * The lanes to show: everyone who can be booked here, plus a closed lane for anyone else who still has
 * bookings in view (bookings switched off, or no longer at this branch), so those bookings stay visible.
 * When the view is filtered to chosen staff, only those are shown. When who can be booked couldn't be loaded
 * (`known` false), the others' lanes show their bookings without saying they're closed: that isn't known.
 */
export function lanesFor(bookable: LaneStaff[], appointments: AppointmentListItem[], filter: string[], known = true): LaneStaff[] {
  if (filter.length > 0 && known) return bookable.filter((s) => filter.includes(s.id));
  const listed = new Set(bookable.map((s) => s.id));
  const others: LaneStaff[] = []; // not bookable here, with bookings in view
  for (const appt of appointments) {
    for (const { staff } of appt.services) {
      if (listed.has(staff.id)) continue;
      listed.add(staff.id);
      others.push({ id: staff.id, firstName: staff.firstName, lastName: staff.lastName ?? "", closed: known, daysOff: staff.daysOff });
    }
  }
  others.sort((a, b) => a.firstName.localeCompare(b.firstName));
  const lanes = [...bookable, ...others];
  return filter.length > 0 ? lanes.filter((s) => filter.includes(s.id)) : lanes; // not known: the chosen staff's bookings stay in view
}

/** Who can be booked here, as the Staff view last reloaded it, and the page's list it was loaded alongside. */
export interface FreshStaff { given: LaneStaff[] | null; staff: LaneStaff[] }

/**
 * Who can be booked here: as the Staff view last reloaded it (so a change made in another tab shows), unless the page
 * has loaded its list again since (that one is newer). Null: the page's list couldn't be loaded and nothing fresher came.
 */
export function bookableNow(given: LaneStaff[] | null, fresh: FreshStaff | null): LaneStaff[] | null {
  return fresh && fresh.given === given ? fresh.staff : given;
}

/** How a manager turns someone's bookings back on (shown in the lane's note, and read out by screen readers). */
export function turnBackOnHint(firstName: string): string {
  return `To allow bookings again, open ${firstName}'s profile under Staff and turn on "Takes bookings".`;
}

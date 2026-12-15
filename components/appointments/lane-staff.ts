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

/** Each person with the time off loaded for the days in view added (past days included), as well as what they came with (each once). */
export function withDaysOff(staff: LaneStaff[], inView: Record<string, DaysOff[]>): LaneStaff[] {
  return staff.map((s) => {
    const had = s.daysOff ?? [], extra = (inView[s.id] ?? []).filter((o) => !had.some((h) => h.from === o.from && h.to === o.to));
    return extra.length > 0 ? { ...s, daysOff: [...had, ...extra] } : s;
  });
}

/** The time off on the days in view, or none when it couldn't be loaded (the lanes still show, without "Off" notes). */
export async function laneTimeOff(load: Promise<ActionResult<Record<string, DaysOff[]>>>): Promise<Record<string, DaysOff[]>> {
  const result = await load.catch(() => null);
  return result?.success ? result.data : {};
}

/**
 * The lanes to show: everyone who can be booked here, plus a closed lane for anyone else who still has
 * bookings in view (bookings switched off, or no longer at this branch), so those bookings stay visible.
 * When the view is filtered to chosen staff, only those are shown.
 */
export function lanesFor(bookable: LaneStaff[], appointments: AppointmentListItem[], filter: string[]): LaneStaff[] {
  if (filter.length > 0) return bookable.filter((s) => filter.includes(s.id));
  const known = new Set(bookable.map((s) => s.id));
  const closed: LaneStaff[] = [];
  for (const appt of appointments) {
    for (const { staff } of appt.services) {
      if (known.has(staff.id)) continue;
      known.add(staff.id);
      closed.push({ id: staff.id, firstName: staff.firstName, lastName: staff.lastName ?? "", closed: true, daysOff: staff.daysOff });
    }
  }
  closed.sort((a, b) => a.firstName.localeCompare(b.firstName));
  return [...bookable, ...closed];
}

/** How a manager turns someone's bookings back on (shown in the lane's note, and read out by screen readers). */
export function turnBackOnHint(firstName: string): string {
  return `To allow bookings again, open ${firstName}'s profile under Staff and turn on "Takes bookings".`;
}

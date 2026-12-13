import type { AppointmentListItem } from "@/lib/actions/appointment";
import type { DaysOff } from "@/lib/types";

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

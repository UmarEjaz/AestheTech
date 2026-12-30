/**
 * Who can be booked or picked as the provider for a service at a salon: active members there who take
 * bookings at THAT branch ("Takes bookings" is set per branch), with an active account. Never a super
 * admin; they run the platform and aren't one of the salon's people. Shared by the booking pages, the
 * calendar and sale pickers, and the check that accepts the chosen staff when a booking is saved, so all of
 * them agree.
 */
export function bookableStaffAt(salonId: string): {
  salonId: string;
  isActive: true;
  isServiceProvider: true;
  user: { isActive: true; isSuperAdmin: false };
} {
  return { salonId, isActive: true, isServiceProvider: true, user: { isActive: true, isSuperAdmin: false } };
}

/**
 * Active members at a branch, whether or not they take new bookings there. Someone who has stopped taking
 * new bookings may still stay on, or go back to, a booking that was already theirs.
 */
export function activeMemberAt(salonId: string): {
  salonId: string;
  isActive: true;
  user: { isActive: true; isSuperAdmin: false };
} {
  return { salonId, isActive: true, user: { isActive: true, isSuperAdmin: false } };
}

/** Who may be on this booking even if they no longer take new bookings: whoever is on it now or had it before. */
export function familiarStaffIds(appt: { services: { staffId: string }[]; pastStaffIds: string[] }): string[] {
  return [...new Set([...appt.services.map((s) => s.staffId), ...appt.pastStaffIds])];
}

/**
 * The booking's past staff after a change: anyone taken off it is added, so the move can be undone even if
 * they've stopped taking new bookings. Null when nobody was taken off (nothing to save).
 */
export function pastStaffAfter(past: string[], before: string[], after: string[]): string[] | null {
  const removed = before.filter((id) => !after.includes(id) && !past.includes(id));
  return removed.length === 0 ? null : [...new Set([...past, ...removed])];
}

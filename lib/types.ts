export type ActionResult<T = void> =
  | { success: true; data: T }
  | { success: false; error: string };

/** Active impersonation/support session details for display (banner, etc.). */
export interface ActiveImpersonation {
  sessionId: string;
  mode: "PLATFORM" | "AS_USER";
  salonId: string;
  salonName: string;
  actingAsUserId: string | null;
  actingAsName: string | null;
  expiresAt: string; // ISO
}

/** Some whole days off, "yyyy-MM-dd" in the salon's calendar, first and last included. */
export interface DaysOff {
  from: string;
  to: string;
  reason: string | null;
  addedBy?: string | null; // who added it
}

/**
 * A server action's result, with a dropped connection (the call itself failing) turned into an ordinary refusal,
 * so the screen shows a message instead of the page breaking.
 */
export function orOffline<T>(call: Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  return call.catch((): ActionResult<T> => ({ success: false, error: "Couldn't reach the server. Check the connection and try again." }));
}

/** getAppointment's refusal when the appointment no longer exists (deleted), as opposed to a failed read. */
export const APPOINTMENT_NOT_FOUND = "Appointment not found";

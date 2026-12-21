import "server-only";
import { hasPermission } from "@/lib/permissions";
import { isModuleEnabled } from "@/lib/actions/modules";

/**
 * May this person see a branch's appointment details (clients, times)? Only with the Appointments module switched on
 * there, as on the Appointments page, and permission to see appointments there (an org owner has every permission).
 * A super admin in support mode sees everything.
 */
export async function seesAppointmentsAt(salonId: string, roleId: string | null, bypass: boolean, userId: string, orgOwner = false): Promise<boolean> {
  if (bypass) return true;
  if (!(await isModuleEnabled(salonId, "appointments"))) return false;
  return orgOwner || (roleId !== null && (await hasPermission(roleId, "appointments:view", false, salonId, userId)));
}

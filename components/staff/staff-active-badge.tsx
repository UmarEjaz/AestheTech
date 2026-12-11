"use client";

import { useState, useTransition, type ReactElement } from "react";
import { UserCheck, UserX } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toggleUserActive } from "@/lib/actions/user";
import { DeactivateStaffDialog } from "./deactivate-staff-dialog";
import { orOffline } from "@/lib/types";

const LOOK_ON = "border-green-200 bg-green-100 text-green-800 dark:border-green-900 dark:bg-green-900/30 dark:text-green-400";
const LOOK_OFF = "border-border bg-secondary text-secondary-foreground";

interface StaffActiveBadgeProps {
  userId: string;
  /** First name, and full name. */
  personName: string;
  fullName: string;
  isActive: boolean;
  /** You may (de)activate them: they rank below you, and they aren't you. */
  canChange: boolean;
  timezone: string;
}

/**
 * Active or inactive, at the top of their profile: a dropdown when you may change it. Deactivating asks first,
 * says what it means, and lists their upcoming bookings at every branch so you can give them to someone else.
 */
export function StaffActiveBadge({ userId, personName, fullName, isActive, canChange, timezone }: StaffActiveBadgeProps): ReactElement {
  const [isPending, startTransition] = useTransition();
  const [confirmOff, setConfirmOff] = useState(false);
  const icon = isActive ? <UserCheck className="mr-1 h-3 w-3" /> : <UserX className="mr-1 h-3 w-3" />;
  if (!canChange) return <Badge className={`border ${isActive ? LOOK_ON : LOOK_OFF}`}>{icon}{isActive ? "Active" : "Inactive"}</Badge>;

  function toggle(): void {
    startTransition(async () => {
      const result = await orOffline(toggleUserActive(userId, !isActive)); // the state this button asks for
      if (!result.success) {
        toast.error(result.error);
        return;
      }
      setConfirmOff(false);
      toast.success(result.data.isActive ? `${fullName} is active again and can sign in.` : `${fullName} is now inactive and can no longer sign in.`);
    });
  }

  return (
    <>
      <Select value={isActive ? "active" : "inactive"} onValueChange={(v) => (v === "active" ? toggle() : setConfirmOff(true))} disabled={isPending}>
        <SelectTrigger aria-label="Account status" className={`h-6 w-auto gap-1 rounded-full border px-2.5 py-0 text-xs font-semibold ${isActive ? LOOK_ON : LOOK_OFF}`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="active">Active</SelectItem>
          <SelectItem value="inactive">Inactive</SelectItem>
        </SelectContent>
      </Select>
      {confirmOff && (
        <DeactivateStaffDialog userId={userId} personName={personName} fullName={fullName} timezone={timezone} isPending={isPending} onCancel={() => setConfirmOff(false)} onConfirm={toggle} />
      )}
    </>
  );
}

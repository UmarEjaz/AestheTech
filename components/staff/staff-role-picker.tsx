"use client";

import { useTransition, type ReactElement } from "react";
import { toast } from "sonner";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { saveStaffBranch, type StaffBranchRow } from "@/lib/actions/staff-transfer";
import { RoleBadge } from "./staff-badges";
import { orOffline } from "@/lib/types";

interface StaffRolePickerProps {
  userId: string;
  personName: string;
  /** Their row for the branch you're using now. */
  row: StaffBranchRow;
  color: string;
}

/** The role badge at the top of a profile: a dropdown when you may change their role at this branch. */
export function StaffRolePicker({ userId, personName, row, color }: StaffRolePickerProps): ReactElement | null {
  const [isPending, startTransition] = useTransition();
  const m = row.membership;
  if (!m) return null;
  if (!row.canEdit || row.bookingOnly) return <RoleBadge label={m.roleName} color={color} />;

  // Their current role stays listed even when it isn't one you could give
  const roles = row.roles.some((r) => r.id === m.roleId) ? row.roles : [{ id: m.roleId, name: m.roleName, slug: "" }, ...row.roles];

  function change(roleId: string): void {
    if (roleId === m!.roleId) return;
    const roleName = roles.find((r) => r.id === roleId)?.name ?? "";
    startTransition(async () => {
      const result = await orOffline(saveStaffBranch({ userId, salonId: row.salonId, roleId, editOnly: true }));
      if (!result.success) {
        toast.error(result.error);
        return;
      }
      toast.success(`${personName} is now ${roleName} at ${row.name}.`);
    });
  }

  return (
    <Select value={m.roleId} onValueChange={change} disabled={isPending}>
      <SelectTrigger
        aria-label={`Role at ${row.name}`}
        className="h-6 w-auto gap-1 rounded-full border px-2.5 py-0 text-xs font-semibold"
        style={{ backgroundColor: `${color}20`, color, borderColor: `${color}40` }}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {roles.map((r) => (
          <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

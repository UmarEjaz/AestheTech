"use client";

import type { ReactElement } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

interface BranchPlaceFieldsProps {
  /** Unique per row, for the labels. */
  idPrefix: string;
  /** Read out with each control, so a screen reader says which branch it's for. */
  branchName: string;
  roles: { id: string; name: string }[];
  roleId: string;
  onRoleChange: (roleId: string) => void;
  /** Role shown read-only (your own row, or a role you can't give). */
  roleLocked?: boolean;
  lockedRoleName?: string;
  bookable: boolean;
  onBookableChange: (bookable: boolean) => void;
  /** Save was pressed with no role picked: say so under the role box (it goes away once one is picked). */
  missingRole?: boolean;
  /** A save is in progress: nothing can be changed until it comes back (a change made meanwhile would be lost). */
  disabled?: boolean;
}

/** A person's role and "Takes bookings" at one branch. Both belong to that branch only. */
export function BranchPlaceFields(props: BranchPlaceFieldsProps): ReactElement {
  const { idPrefix, branchName, roles, roleId, onRoleChange, roleLocked, lockedRoleName, bookable, onBookableChange, missingRole, disabled } = props;
  const invalid = !!missingRole && !roleId; // asked for and still missing: gone (and no longer announced) once one is picked
  // Hidden words, after a space, so a screen reader hears e.g. "Role at Downtown"
  const at = (
    <>
      {" "}
      <span className="sr-only">at {branchName}</span>
    </>
  );
  return (
    <div className="space-y-1.5">
    {/* items-end lines the switch box up with the role box (both 40px tall) under its label */}
    <div className="grid gap-3 sm:grid-cols-2 sm:items-end">
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-role`} className="text-xs text-muted-foreground">Role{at}</Label>
        {roleLocked ? (
          <Input id={`${idPrefix}-role`} readOnly value={lockedRoleName ?? "—"} className="bg-muted/40" />
        ) : (
          <Select value={roleId} onValueChange={onRoleChange} disabled={disabled}>
            <SelectTrigger id={`${idPrefix}-role`} aria-required="true" aria-invalid={invalid} aria-describedby={invalid ? `${idPrefix}-role-error` : undefined}>
              <SelectValue placeholder="Select a role" />
            </SelectTrigger>
            <SelectContent>
              {roles.map((r) => (
                <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>
      <div className="flex items-center justify-between gap-3 rounded-md border px-3 h-10">
        <Label htmlFor={`${idPrefix}-bookable`} className="text-sm font-normal">Takes bookings{at}</Label>
        <Switch id={`${idPrefix}-bookable`} checked={bookable} onCheckedChange={onBookableChange} disabled={disabled} />
      </div>
    </div>
    {/* Under the row, not inside it, so the switch stays lined up with the role box */}
    {invalid && <p id={`${idPrefix}-role-error`} className="text-sm text-destructive">Pick a role.</p>}
    </div>
  );
}

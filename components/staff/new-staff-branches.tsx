"use client";

import type { ReactElement } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import type { StaffBranchRow } from "@/lib/actions/staff-transfer";
import { BranchPlaceFields } from "./branch-place-fields";

export interface NewStaffBranch {
  salonId: string;
  roleId: string;
  isServiceProvider: boolean;
}

interface NewStaffBranchesProps {
  /** The organization's other branches where the signed-in person may add staff. */
  rows: StaffBranchRow[];
  value: NewStaffBranch[];
  onChange: (value: NewStaffBranch[]) => void;
  /** Create was pressed: mark each ticked branch still without a role. */
  showMissing?: boolean;
}

/** "Add staff": the other branches the new person also starts at, each with its own role and bookings. */
export function NewStaffBranches({ rows, value, onChange, showMissing }: NewStaffBranchesProps): ReactElement | null {
  if (rows.length === 0) return null;
  const set = (salonId: string, next: NewStaffBranch | null): void =>
    onChange([...value.filter((b) => b.salonId !== salonId), ...(next ? [next] : [])]);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Other Branches</CardTitle>
        <CardDescription>Tick any other branch this person also works at. Everyone added here starts at this branch.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {rows.map((row) => {
          const picked = value.find((b) => b.salonId === row.salonId);
          const id = `new-branch-${row.salonId}`;
          return (
            <div key={row.salonId} className="space-y-3 rounded-lg border p-3">
              <div className="flex items-center gap-2">
                <Checkbox
                  id={`${id}-works`}
                  checked={picked !== undefined}
                  onCheckedChange={(v) => set(row.salonId, v === true ? { salonId: row.salonId, roleId: "", isServiceProvider: true } : null)}
                />
                <Label htmlFor={`${id}-works`} className="font-medium">{row.name}</Label>
              </div>
              {picked && (
                <BranchPlaceFields
                  idPrefix={id}
                  branchName={row.name}
                  roles={row.roles}
                  roleId={picked.roleId}
                  onRoleChange={(roleId) => set(row.salonId, { ...picked, roleId })} // none picked for you: a deliberate choice
                  bookable={picked.isServiceProvider}
                  onBookableChange={(isServiceProvider) => set(row.salonId, { ...picked, isServiceProvider })}
                  missingRole={showMissing}
                />
              )}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

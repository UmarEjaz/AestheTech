"use client";

import { useState, useTransition, type ReactElement } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Lock } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { removeStaffFromBranch, saveStaffBranch, type StaffBranchRow } from "@/lib/actions/staff-transfer";
import { BranchPlaceFields } from "./branch-place-fields";
import { BookingsOffNote, ConfirmRemove } from "./branch-bookings-notices";
import { orOffline } from "@/lib/types";

interface StaffBranchesEditorProps {
  userId: string;
  personName: string;
  rows: StaffBranchRow[];
  /** The salon's timezone, for showing booking times. */
  timezone: string;
}

/** The staff profile's Branches section: where this person works, their role and bookings at each branch. */
export function StaffBranchesEditor({ userId, personName, rows, timezone }: StaffBranchesEditorProps): ReactElement {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Branches</CardTitle>
        <CardDescription>Where {personName} works, with {personName}&apos;s role at each branch and whether clients can book {personName} there.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {rows.map((row) => (
          <BranchRow key={row.salonId} userId={userId} personName={personName} row={row} timezone={timezone} />
        ))}
      </CardContent>
    </Card>
  );
}

/**
 * What to save at a branch: a new place (only ever added, never an edit of one added meanwhile), or only what changed
 * in an existing one (never bringing back a place removed meanwhile, nor undoing someone else's change to the other field).
 */
function placeChange(userId: string, salonId: string, m: Saved, roleId: string, bookable: boolean): Parameters<typeof saveStaffBranch>[0] {
  if (m === null) return { userId, salonId, roleId, isServiceProvider: bookable, addOnly: true };
  return { userId, salonId, editOnly: true, ...(roleId !== m.roleId && { roleId }), ...(bookable !== m.isServiceProvider && { isServiceProvider: bookable }) };
}

/** A place as saved: what the row compares its drafts with. */
type Saved = { roleId: string; isServiceProvider: boolean } | null;
const savedKey = (m: Saved): string => `${m === null}:${m?.roleId}:${m?.isServiceProvider}`;

function BranchRow({ userId, personName, row, timezone }: { userId: string; personName: string; row: StaffBranchRow; timezone: string }): ReactElement {
  const m = row.membership;
  const id = `branch-${row.salonId}`;
  const [worksHere, setWorksHere] = useState(m !== null);
  const [roleId, setRoleId] = useState(m?.roleId ?? ""); // a new branch has no role picked for you: a deliberate choice
  const [bookable, setBookable] = useState(m?.isServiceProvider ?? true);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [triedSave, setTriedSave] = useState(false);
  const [isPending, startTransition] = useTransition();
  const router = useRouter();

  // When the saved values change, each field not being edited takes the new value, and one being edited keeps the draft
  const saved = savedKey(m);
  const [seen, setSeen] = useState<{ saved: string; m: Saved }>({ saved, m });
  const [addedMeanwhile, setAddedMeanwhile] = useState(false);
  const [ownSave, setOwnSave] = useState<{ row: StaffBranchRow; now: Saved } | null>(null); // this row's save, till the page refreshes
  const refreshedSinceSave = ownSave !== null && row !== ownSave.row;
  if (refreshedSinceSave || (ownSave === null && seen.saved !== saved)) {
    const was = refreshedSinceSave ? ownSave.now : seen.m; // what this row saved counts as seen, even if put back meanwhile
    const lostAdd = was === null && m !== null && worksHere && !isPending; // someone else added them first: show what they saved
    if (lostAdd || worksHere === (was !== null)) setWorksHere(m !== null);
    if (lostAdd || roleId === (was?.roleId ?? "")) setRoleId(m?.roleId ?? "");
    if (lostAdd || bookable === (was?.isServiceProvider ?? true)) setBookable(m?.isServiceProvider ?? true);
    setAddedMeanwhile(lostAdd);
    setOwnSave(null);
    setTriedSave(false);
    setSeen({ saved, m });
  }

  // Their current role stays listed even when it isn't one you could give (e.g. a branch owner)
  const roles = m && !row.roles.some((r) => r.id === m.roleId) ? [{ id: m.roleId, name: m.roleName, slug: "" }, ...row.roles] : row.roles;
  const base = ownSave ? ownSave.now : m; // just saved: compared with that, not with the page from before the save
  const changed = base === null ? worksHere : roleId !== base.roleId || bookable !== base.isServiceProvider;

  // Unticking a branch they work at asks straight away; ticking one they don't work at waits for Save
  function toggleWorksHere(checked: boolean): void {
    if (!checked && m) setConfirmRemove(true);
    else {
      setWorksHere(checked);
      setTriedSave(false); // ticked again: a fresh start, no "Pick a role." until Save is pressed
    }
  }

  function remove(): void {
    startTransition(async () => {
      const result = await orOffline(removeStaffFromBranch(userId, row.salonId));
      if (!result.success) {
        toast.error(result.error);
        return;
      }
      setConfirmRemove(false);
      toast.success(`${personName} no longer works at ${row.name}.`);
      // They're no longer staff at the branch you're using, so their profile here is gone: back to the list
      if (row.isCurrent) router.push("/dashboard/staff");
    });
  }

  function save(): void {
    if (!roleId) {
      setTriedSave(true);
      document.getElementById(`${id}-role`)?.focus();
      return;
    }
    setAddedMeanwhile(false);
    startTransition(async () => {
      const roleName = roles.find((r) => r.id === roleId)?.name ?? "";
      const change = placeChange(userId, row.salonId, base, roleId, bookable);
      const result = await orOffline(saveStaffBranch(change));
      if (!result.success) {
        toast.error(result.error);
        return;
      }
      const canBook = result.data.isServiceProvider; // as saved: someone may have changed it meanwhile
      const now = { roleId: change.roleId ?? m?.roleId ?? roleId, isServiceProvider: canBook }; // what's saved now, as far as this save knows
      setWorksHere(true);
      setRoleId(now.roleId);
      setBookable(canBook);
      setOwnSave({ row, now }); // the page as it was when Save was pressed: once it refreshes, it shows what's saved
      if (m === null) toast.success(`${personName} now works at ${row.name} as ${roleName}${canBook ? " and can be booked there" : ""}.`);
      else if (change.roleId) toast.success(`${personName} is now ${roleName} at ${row.name}, ${canBook ? "and can be booked there" : "and can't be booked there"}.`);
      else toast.success(canBook ? `Clients can now book ${personName} at ${row.name}.` : `Clients can no longer book ${personName} at ${row.name}.`); // only bookings changed: their role may have been changed meanwhile
    });
  }

  return (
    <div className="space-y-3 rounded-lg border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-medium">{row.name}</span>
          {row.isMain && <Badge variant="secondary">Main</Badge>}
          {row.isCurrent && <Badge variant="outline">Branch you&apos;re using</Badge>}
        </div>
        {row.canEdit && !row.bookingOnly ? (
          <div className="flex items-center gap-2">
            <Checkbox id={`${id}-works`} checked={worksHere} onCheckedChange={(v) => toggleWorksHere(v === true)} disabled={isPending} />
            <Label htmlFor={`${id}-works`} className="text-sm font-normal">Works here</Label>
          </div>
        ) : (
          !row.canEdit && (
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              <Lock className="h-3 w-3" /> You can&apos;t change this branch
            </span>
          )
        )}
      </div>

      {addedMeanwhile && worksHere && <p className="text-sm text-muted-foreground" role="status">Someone else just added {personName} here as {m?.roleName}. Change it below if needed.</p>}
      {!worksHere ? (
        <p className="text-sm text-muted-foreground">Doesn&apos;t work here.</p>
      ) : row.canEdit ? (
        <BranchPlaceFields
          idPrefix={id}
          branchName={row.name}
          roles={roles}
          roleId={roleId}
          onRoleChange={setRoleId}
          roleLocked={row.bookingOnly}
          lockedRoleName={m?.roleName}
          bookable={bookable}
          onBookableChange={setBookable}
          missingRole={triedSave}
          disabled={isPending}
        />
      ) : (
        <p className="text-sm text-muted-foreground">
          {m?.roleName} · {m?.isServiceProvider ? "Takes bookings" : "Doesn't take bookings"}
        </p>
      )}

      {m?.isServiceProvider && worksHere && !bookable && <BookingsOffNote userId={userId} personName={personName} row={row} timezone={timezone} />}

      {row.canEdit && changed && (
        <div className="flex justify-end">
          <Button size="sm" onClick={save} disabled={isPending}>
            {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Save
          </Button>
        </div>
      )}
      {confirmRemove && (
        <ConfirmRemove userId={userId} personName={personName} row={row} timezone={timezone} onClose={() => setConfirmRemove(false)} isPending={isPending} onConfirm={remove} />
      )}
    </div>
  );
}

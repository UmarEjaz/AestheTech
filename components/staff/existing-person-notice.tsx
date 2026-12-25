"use client";

import { useEffect, useState, useTransition, type ReactElement } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRight, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { assignStaffToBranch, findExistingStaff, type ExistingPerson } from "@/lib/actions/staff-transfer";
import { BranchPlaceFields } from "./branch-place-fields";
import { orOffline } from "@/lib/types";

/**
 * While "Add Staff" is filled in: is this someone already in the organization (same email, or same phone)?
 * Asked a moment after typing stops. Either means they already have an account, so no new one is made.
 */
export function useExistingPerson(email: string, phone: string): ExistingPerson | null {
  const lookFor = email.includes("@") ? email : undefined;
  const key = `${lookFor ?? ""}|${phone.trim()}`;
  // Kept with the email and phone it was found for, so it disappears as soon as either changes
  const [found, setFound] = useState<{ key: string; person: ExistingPerson | null }>({ key: "", person: null });
  useEffect(() => {
    if (!lookFor && !phone.trim()) return; // nothing to look for yet
    let live = true;
    const timer = setTimeout(() => {
      findExistingStaff({ email: lookFor, phone })
        .then((result) => live && setFound({ key, person: result.success ? result.data : null }))
        .catch(() => live && setFound({ key, person: null }));
    }, 400);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [key, lookFor, phone]);
  return found.key === key ? found.person : null;
}

/** Who they are ("This email belongs to James Brown, who already works at another branch"), and what to do next. */
function describe(person: ExistingPerson): { by: string; where: string; next: string | null } {
  const first = person.firstName;
  return {
    by: person.matchedBy === "email" ? "This email" : "This phone number",
    // Never which branch: you may not manage it, and you don't need to know to add them here
    where: person.worksHere ? "already works here" : "already works at another branch",
    next: person.worksHere
      ? person.isActive ? null : `${first}'s account is inactive.`
      : person.isActive
        ? `To add ${first} to ${person.here.name}, pick a role and click Add.`
        : `${first}'s account is inactive: someone who manages ${first} at every branch must make it active again before ${first} can be added.`,
  };
}

/**
 * The same words in one line, for a screen reader: put into a status area that's always on the page, since one that
 * appears already filled in often isn't read out.
 */
export function existingPersonAnnouncement(person: ExistingPerson): string {
  const { by, where, next } = describe(person);
  return `${by} belongs to ${person.name}, who ${where}.${next ? ` ${next}` : ""}`;
}

/** Beside the email or phone that matched. Someone already working here gets a link to their profile instead. */
export function ExistingPersonMessage({ person }: { person: ExistingPerson }): ReactElement {
  const first = person.firstName;
  const { by, where, next } = describe(person);
  const initials = person.name.split(" ").map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  return (
    // No box: their initials in a purple circle, like a person in a list, with two lines beside it, set level with
    // the field (under its label's height), so it reads as part of the row
    <div className="flex items-center gap-3 text-sm sm:pt-6">
      <span aria-hidden className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary ring-2 ring-primary/20">
        {initials}
      </span>
      <span className="min-w-0">
        {/* Who they are on one line, what to do next on the other */}
        <span className="block">{by} belongs to <span className="font-semibold">{person.name}</span>, who {where}.</span>
        {next && <span className="block text-muted-foreground">{next}</span>}
        {person.worksHere && (
          <Link href={`/dashboard/staff/${person.id}`} className="inline-flex items-center gap-1 font-medium text-primary underline-offset-4 hover:underline">
            Open {first}&apos;s profile <ArrowRight className="h-3.5 w-3.5" aria-hidden />
          </Link>
        )}
      </span>
    </div>
  );
}

interface ExistingPersonNoticeProps {
  person: ExistingPerson;
  /** The roles you may give here; none is picked for you. */
  roles: { id: string; name: string }[];
  roleId: string;
  onRoleChange: (roleId: string) => void;
  isServiceProvider: boolean;
  onBookableChange: (bookable: boolean) => void;
}

/**
 * Everything needed to add someone who already has an account to this branch, in one box (shown only when they can be).
 * Only this branch: more branches are added afterwards from their profile, which opens next.
 */
export function ExistingPersonNotice({ person, roles, roleId, onRoleChange, isServiceProvider, onBookableChange }: ExistingPersonNoticeProps): ReactElement | null {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [triedAdd, setTriedAdd] = useState(false);
  const first = person.firstName;
  const canAddElsewhere = person.canAddElsewhere;
  if (person.worksHere || !person.isActive) return null;

  function addHere(): void {
    if (!roleId) {
      setTriedAdd(true);
      document.getElementById("existing-here-role")?.focus();
      return;
    }
    startTransition(async () => {
      const result = await orOffline(assignStaffToBranch(person.id, person.here.id, roleId, isServiceProvider));
      if (!result.success) {
        toast.error(result.error);
        return; // not added: stay on the form
      }
      toast.success(`${person.name} now works at ${person.here.name} too.${canAddElsewhere ? ` To add ${first} to more branches, use Branches on this profile.` : ""}`);
      router.push(`/dashboard/staff/${person.id}`);
    });
  }

  return (
    <section aria-labelledby="existing-add-title" className="space-y-4 rounded-lg border border-primary/40 bg-primary/5 p-4 text-sm">
      <div>
        <h2 id="existing-add-title" className="text-base font-semibold">Add {first} to {person.here.name}</h2>
        <p className="text-muted-foreground">{first} keeps the same account and password.</p>
      </div>
      <BranchPlaceFields
        idPrefix="existing-here"
        branchName={person.here.name}
        roles={roles}
        roleId={roleId}
        onRoleChange={onRoleChange}
        bookable={isServiceProvider}
        onBookableChange={onBookableChange}
        missingRole={triedAdd}
      />
      {/* One row: the note on the left, the buttons on the right (Cancel first, like every form); stacked on a phone */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        {/* Only for someone who could: otherwise it points at something they can't do */}
        {canAddElsewhere ? <p className="text-muted-foreground">To add {first} to more branches, use Branches on {first}&apos;s profile afterwards.</p> : <span />}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => router.back()} disabled={isPending}>Cancel</Button>
          <Button type="button" size="sm" onClick={addHere} disabled={isPending}>
            {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Add {first} to {person.here.name}
          </Button>
        </div>
      </div>
    </section>
  );
}

"use client";

import { useEffect, useState, useTransition, type ReactElement } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2, UserCheck } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { assignStaffToBranch, findExistingStaff, type ExistingPerson } from "@/lib/actions/staff-transfer";
import type { NewStaffBranch } from "./new-staff-branches";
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

interface ExistingPersonNoticeProps {
  person: ExistingPerson;
  /** Their role and bookings here, and any other branches ticked, from the form. */
  roleId: string;
  /** That role's name, to say what they'd be here. */
  roleName: string;
  isServiceProvider: boolean;
  otherBranches: NewStaffBranch[];
}

/** "This is James Brown, who already has an account": add them here instead of making a second account. */
export function ExistingPersonNotice({ person, roleId, roleName, isServiceProvider, otherBranches }: ExistingPersonNoticeProps): ReactElement {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const first = person.firstName;
  const by = person.matchedBy === "email" ? "This email" : "This phone number";
  const where = person.branches.length > 0 ? ` (works at ${person.branches.join(", ")})` : "";

  function addHere(): void {
    startTransition(async () => {
      // This branch first, then any other branches ticked on the form, skipping ones they already work at
      const places = [{ salonId: person.here.id, roleId, isServiceProvider }, ...otherBranches.filter((b) => b.salonId !== person.here.id)]
        .filter((b) => !person.branchIds.includes(b.salonId));
      for (const [i, place] of places.entries()) {
        const result = await orOffline(assignStaffToBranch(person.id, place.salonId, place.roleId, place.isServiceProvider));
        if (!result.success) {
          toast.error(result.error);
          if (i === 0) return; // not added here: stay on the form
          break;
        }
      }
      toast.success(`${person.name} now works at ${person.here.name} too. No new account was made.`);
      router.push(`/dashboard/staff/${person.id}`);
    });
  }

  return (
    <div className="space-y-3 rounded-lg border border-primary/40 bg-primary/5 p-4 text-sm">
      {/* Only the message is announced, not the buttons below it */}
      <p role="status" className="flex items-start gap-2">
        <UserCheck className="mt-0.5 h-4 w-4 flex-shrink-0 text-primary" />
        <span>
          {by} belongs to <span className="font-medium">{person.name}</span>{where}, who already has an account.
          {person.worksHere
            ? `${person.isActive ? "" : ` ${first}'s account is inactive.`} ${first} already works at ${person.here.name}.`
            : person.isActive
              ? ` Add ${first} to ${person.here.name} as ${roleName || "the role picked below"} instead of making a second account? (Change the role below first if needed.)`
              : ` ${first}'s account is inactive: someone who manages ${first} at every branch must make it active again before ${first} can be added.`}
        </span>
      </p>
      <div className="flex flex-wrap gap-2">
        {person.worksHere ? (
          <Button asChild size="sm" variant="outline">
            <Link href={`/dashboard/staff/${person.id}`}>Open {first}&apos;s profile</Link>
          </Button>
        ) : (
          person.isActive && <Button type="button" size="sm" onClick={addHere} disabled={isPending || !roleId}>
            {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Add {first} to {person.here.name}
          </Button>
        )}
      </div>
    </div>
  );
}

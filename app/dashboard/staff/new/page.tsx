import { auth } from "@/lib/auth";
import { getEffectiveActor } from "@/lib/effective-actor";
import { redirect } from "next/navigation";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { StaffForm } from "@/components/staff/staff-form";
import { Button } from "@/components/ui/button";
import { hasPermission } from "@/lib/permissions";
import { redirectAccessDenied } from "@/lib/redirect-access-denied";
import { requireModule } from "@/lib/require-module";
import { getStaffBranches } from "@/lib/actions/staff-transfer";
import type { ReactElement } from "react";

export default async function NewStaffPage(): Promise<ReactElement> {
  const session = await auth();

  if (!session) {
    redirect("/login");
  }

  const actor = getEffectiveActor(session.user);
  const isSuperAdmin = actor.isSuperAdmin;
  if (!session.user.salonRole && !isSuperAdmin) {
    redirectAccessDenied();
  }
  const userRole = session.user.salonRole ?? null;
  const userRoleId = actor.roleId;

  const salonId = actor.salonId;
  await requireModule("staff");
  const permUserId = actor.userId;
  if (!(await hasPermission(userRoleId, "staff:create", isSuperAdmin, salonId, permUserId))) {
    redirectAccessDenied(["staff:create"]);
  }
  // The other branches they may also start at: the ones where you can add staff
  const branches = await getStaffBranches();
  const otherBranches = branches.success ? branches.data.filter((b) => !b.isCurrent && b.canEdit) : [];

  return (
    <>
      <div className="space-y-6">
        {/* Header */}
        <div className="flex items-center gap-4">
          <Button variant="ghost" size="icon" asChild>
            <Link href="/dashboard/staff">
              <ArrowLeft className="h-5 w-5" />
              <span className="sr-only">Back to staff</span>
            </Link>
          </Button>
          <div>
            <h1 className="text-3xl font-bold">Add New Staff Member</h1>
            <p className="text-muted-foreground">
              Create a new account for a staff member
            </p>
          </div>
        </div>

        {/* Form */}
        <StaffForm currentUserRole={userRole} isSuperAdmin={isSuperAdmin} otherBranches={otherBranches} />
      </div>
    </>
  );
}

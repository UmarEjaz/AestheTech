import type { ReactElement } from "react";
import { auth } from "@/lib/auth";
import { getEffectiveActor } from "@/lib/effective-actor";
import { redirect, notFound } from "next/navigation";
import { formatInTz } from "@/lib/utils/timezone";
import { getSettings } from "@/lib/actions/settings";
import { Briefcase, Clock } from "lucide-react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { StaffRecentAppointments } from "@/components/staff/staff-recent-appointments";
import { getUserById } from "@/lib/actions/user";
import { hasPermission, canManageRole } from "@/lib/permissions";
import { redirectAccessDenied } from "@/lib/redirect-access-denied";
import { requireModule } from "@/lib/require-module";
import { PasswordResetDialog } from "@/components/staff/password-reset-dialog";
import { UserPermissionsSection } from "@/components/staff/staff-profile-sections";
import { StaffBranchesEditor } from "@/components/staff/staff-branches-editor";
import { StaffRolePicker } from "@/components/staff/staff-role-picker";
import { RoleBadge } from "@/components/staff/staff-badges";
import { getStaffBranches } from "@/lib/actions/staff-transfer";
import { isOrgOwnerOver } from "@/lib/user-account-guard";
import { EditableStaffName, StaffContactCard, type EditablePerson } from "@/components/staff/staff-details-editor";
import { StaffBookingsBadge } from "@/components/staff/staff-bookings-badge";
import { StaffActiveBadge } from "@/components/staff/staff-active-badge";
import { StaffScheduleCard } from "@/components/staff/staff-schedule-card";
import { canSaveWeek } from "@/lib/validations/schedule";
import { BackToStaff, StaffStepper } from "@/components/staff/staff-profile-nav";
import { staffNeighbours } from "@/lib/staff-neighbours";
import { isModuleEnabled } from "@/lib/actions/modules";
import { seesAppointmentsAt } from "@/lib/appointment-visibility";
import { getTimeOff, timeOffPermissions } from "@/lib/actions/time-off";
import { StaffTimeOffCard } from "@/components/staff/staff-time-off-card";

export default async function StaffDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<ReactElement> {
  const session = await auth();

  if (!session) {
    redirect("/login");
  }

  const { id } = await params;
  if (!session.user.salonRole && !session.user.isSuperAdmin) {
    redirectAccessDenied();
  }
  const actor = getEffectiveActor(session.user);
  const userRoleId = actor.roleId;
  const isSuperAdmin = actor.isSuperAdmin;
  const salonId = actor.salonId;
  await requireModule("staff");

  const permUserId = actor.userId;
  if (!await hasPermission(userRoleId, "staff:view", isSuperAdmin, salonId, permUserId)) {
    redirectAccessDenied(["staff:view"]);
  }

  const can = (permission: string): Promise<boolean> => hasPermission(userRoleId, permission, isSuperAdmin, salonId, permUserId);
  const [hasEditPermission, canManagePermissions, canUpdateAppt, canCancelAppt, canDeleteAppt, schedulePerms, schedulesOn, canViewAppt] = await Promise.all([
    can("staff:update"),
    can("permissions:manage"),
    can("appointments:update"),
    can("appointments:cancel"),
    can("appointments:delete"),
    Promise.all(["schedules:create", "schedules:update", "schedules:delete"].map(can)),
    salonId ? isModuleEnabled(salonId, "schedules") : Promise.resolve(false),
    salonId ? seesAppointmentsAt(salonId, userRoleId, isSuperAdmin, permUserId) : Promise.resolve(false), // the recent appointments list (clients and times), as on the Appointments page
  ]);

  const [result, settingsResult, branchesResult, neighbours, timeOff, timeOffCan] = await Promise.all([
    getUserById(id),
    getSettings(),
    getStaffBranches(id),
    salonId ? staffNeighbours(salonId, id) : Promise.resolve(null),
    getTimeOff(id),
    timeOffPermissions(),
  ]);
  const branchRows = branchesResult.success ? branchesResult.data : null;
  const currentRow = branchRows?.find((r) => r.isCurrent);
  const tz = settingsResult.success ? settingsResult.data.timezone : "UTC";
  const currencyCode = settingsResult.success ? settingsResult.data.currencyCode : "USD";

  if (!result.success) {
    notFound();
  }

  const user = result.data;

  // Only show edit controls if the viewer outranks the viewed user here, or owns the organization
  const canManageThisUser = (await canManageRole(userRoleId, user.roleDefinitionId ?? "", isSuperAdmin, salonId)) || (salonId !== null && (await isOrgOwnerOver(actor.userId, user.id, salonId)));
  const canEdit = hasEditPermission && canManageThisUser;
  // A user can always edit their own name, email and phone (their own role and bookings stay locked)
  const isSelf = actor.userId === user.id;
  // Name, email and phone: their own, or someone they manage
  const canEditDetails = canEdit || isSelf;
  const person: EditablePerson = { id: user.id, firstName: user.firstName, lastName: user.lastName, email: user.email, phone: user.phone };

  const initials = `${user.firstName[0] || ""}${user.lastName[0] || ""}`.toUpperCase();

  return (
    <>
      <div className="space-y-6">
        {/* ← All staff, then ‹ 3 of 7 › to step through the list without going back to it */}
        <div className="flex flex-wrap items-center gap-x-8 gap-y-2">
          <BackToStaff />
          {neighbours && <StaffStepper neighbours={neighbours} />}
        </div>
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div className="flex items-center gap-4">
            <Avatar className="h-16 w-16">
              <AvatarFallback className="text-xl bg-purple-100 text-purple-600">
                {initials}
              </AvatarFallback>
            </Avatar>
            <div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <EditableStaffName person={person} canEdit={canEditDetails} />
                <StaffActiveBadge userId={user.id} personName={user.firstName} fullName={`${user.firstName} ${user.lastName}`} isActive={user.isActive} canChange={canEdit && !isSelf} timezone={tz} />
              </div>
              <div className="flex flex-wrap items-center gap-2 mt-1">
                {currentRow?.membership ? (
                  <StaffRolePicker userId={user.id} personName={user.firstName} row={currentRow} color={user.roleColor} />
                ) : (
                  <RoleBadge label={user.roleLabel || user.role} color={user.roleColor} />
                )}
                {currentRow && <StaffBookingsBadge userId={user.id} personName={user.firstName} row={currentRow} timezone={tz} />}
              </div>
            </div>
          </div>
          {canEdit && (
            <PasswordResetDialog userId={user.id} userName={`${user.firstName} ${user.lastName}`} />
          )}
        </div>

        <div className="grid gap-6 md:grid-cols-3">
          <StaffContactCard person={person} canEdit={canEditDetails} joined={formatInTz(user.createdAt, "MMMM d, yyyy", tz)} />

          {/* Stats */}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Performance</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-sm">
                  <Briefcase className="h-4 w-4 text-muted-foreground" />
                  <span>Total Appointments</span>
                </div>
                <span className="font-bold">{user._count.appointments}</span>
              </div>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-sm">
                  <Clock className="h-4 w-4 text-muted-foreground" />
                  <span>Total Sales</span>
                </div>
                <span className="font-bold">{user._count.sales}</span>
              </div>
            </CardContent>
          </Card>

          <StaffScheduleCard salonId={salonId ?? undefined} staffId={user.id} fullName={`${user.firstName} ${user.lastName}`} shifts={user.schedules} canEdit={schedulesOn && canSaveWeek(new Set(user.schedules.map((s) => s.dayOfWeek)).size, schedulePerms)} />
        </div>

        {timeOff.success && (
          <StaffTimeOffCard staffId={user.id} personName={user.firstName} items={timeOff.data.items} hasMore={timeOff.data.hasMore} canAdd={timeOffCan.canAdd} canRemove={timeOffCan.canRemove} timezone={tz} />
        )}

        {/* Recent Appointments */}
        {canViewAppt && <Card>
          <CardHeader>
            <CardTitle>Recent Appointments</CardTitle>
            <CardDescription>Last 10 appointments handled by this staff member</CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            <StaffRecentAppointments appointments={user.appointments} timezone={tz} currencyCode={currencyCode} permissions={{ canUpdate: canUpdateAppt, canCancel: canCancelAppt, canDelete: canDeleteAppt }} />
          </CardContent>
        </Card>}
        {/* Only for an organization with more than one branch: with one, role and bookings are set above */}
        {branchRows && branchRows.length > 1 && <StaffBranchesEditor userId={user.id} personName={user.firstName} rows={branchRows} timezone={tz} />}
        {/* Permission Overrides (Owner/settings:manage only) */}
        {canManagePermissions && canManageThisUser && <UserPermissionsSection userId={user.id} />}
      </div>
    </>
  );
}


"use client";

import { useState, type ReactElement } from "react";
import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2, Scissors } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { userSchema, UserFormData, UserFormInput } from "@/lib/validations/user";
import { createUser } from "@/lib/actions/user";
import { useRoles, type RoleInfo } from "@/lib/roles-context";
import { SYSTEM_ROLES, SYSTEM_ROLE_HIERARCHY } from "@/lib/roles";
import type { StaffBranchRow } from "@/lib/actions/staff-transfer";
import { PasswordField } from "./password-field";
import { NewStaffBranches, type NewStaffBranch } from "./new-staff-branches";
import { ExistingPersonNotice, useExistingPerson } from "./existing-person-notice";
import { orOffline } from "@/lib/types";

interface StaffFormProps {
  currentUserRole: string | null;
  isSuperAdmin?: boolean;
  /** The other branches they may also start at. */
  otherBranches?: StaffBranchRow[];
}

/** "Add Staff": a new person, their role and bookings here, any other branches, and their password.
 *  (An existing person is edited on their profile.) */
export function StaffForm({ currentUserRole, isSuperAdmin = false, otherBranches = [] }: StaffFormProps): ReactElement {
  const router = useRouter();
  const roles = useRoles();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [extraBranches, setExtraBranches] = useState<NewStaffBranch[]>([]);
  // Roles are identified by their RoleDefinition id; a new person starts as Staff
  const initialRoleId = roles.find((r) => r.slug === SYSTEM_ROLES.STAFF)?.id ?? "";
  const [selectedRole, setSelectedRole] = useState<string>(initialRoleId);
  const [isServiceProvider, setIsServiceProvider] = useState(true); // on by default, like every other branch ticked

  // Filter available roles based on current user's role hierarchy
  const getAvailableRoles = (): RoleInfo[] => {
    // Super admins can assign any role
    if (isSuperAdmin) return roles;
    if (!currentUserRole) return [];

    const currentLevel = roles.find((r) => r.slug === currentUserRole)?.hierarchyLevel
      ?? SYSTEM_ROLE_HIERARCHY[currentUserRole] ?? 0;

    return roles.filter((r) => currentLevel > r.hierarchyLevel);
  };

  const availableRoles = getAvailableRoles();

  const {
    register,
    handleSubmit,
    watch,
    formState: { errors },
  } = useForm<UserFormInput, unknown, UserFormData>({
    resolver: zodResolver(userSchema),
    defaultValues: {
      firstName: "",
      lastName: "",
      email: "",
      phone: "",
      role: initialRoleId,
      password: "",
      confirmPassword: "",
    },
  });

  // Someone already in the organization with this email or phone: offer to add them here instead
  // An email or phone belongs to one person, so a second account can't be made with either
  const existing = useExistingPerson(watch("email") ?? "", watch("phone") ?? "");

  const onSubmit = async (data: UserFormData): Promise<void> => {
    setIsSubmitting(true);

    try {
      const formData = { ...data, role: selectedRole, isServiceProvider };

      const result = await orOffline(createUser({ ...formData, otherBranches: extraBranches }));
      if (result.success) {
        toast.success(`${formData.firstName} ${formData.lastName} was added${extraBranches.length > 0 ? ` at ${extraBranches.length + 1} branches` : ""}`);
        router.push(`/dashboard/staff/${result.data.id}`);
      } else {
        toast.error(result.error);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Basic Information</CardTitle>
          <CardDescription>
            Enter the staff member&apos;s personal details
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="firstName">First Name *</Label>
              <Input
                id="firstName"
                {...register("firstName")}
                placeholder="John"
              />
              {errors.firstName && (
                <p className="text-sm text-destructive">{errors.firstName.message}</p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="lastName">Last Name *</Label>
              <Input
                id="lastName"
                {...register("lastName")}
                placeholder="Doe"
              />
              {errors.lastName && (
                <p className="text-sm text-destructive">{errors.lastName.message}</p>
              )}
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="email">Email *</Label>
              <Input
                id="email"
                type="email"
                {...register("email")}
                placeholder="john@example.com"
              />
              {errors.email && (
                <p className="text-sm text-destructive">{errors.email.message}</p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="phone">Phone</Label>
              <Input
                id="phone"
                {...register("phone")}
                placeholder="+1 (555) 123-4567"
              />
              {errors.phone && (
                <p className="text-sm text-destructive">{errors.phone.message}</p>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      {existing && (
        <ExistingPersonNotice person={existing} roleId={selectedRole} roleName={roles.find((r) => r.id === selectedRole)?.name ?? ""} isServiceProvider={isServiceProvider} otherBranches={extraBranches} />
      )}

      <Card>
        <CardHeader>
          <CardTitle>Role & Permissions</CardTitle>
          <CardDescription>
            Assign a role to determine what this staff member can access
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="role">Role *</Label>
            <Select
              value={selectedRole}
              onValueChange={(value) => setSelectedRole(value)}
            >
              <SelectTrigger id="role">
                <SelectValue placeholder="Select a role" />
              </SelectTrigger>
              <SelectContent>
                {availableRoles.map((role) => (
                  <SelectItem key={role.id} value={role.id}>
                    {role.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {availableRoles.length === 0 && (
              <p className="text-sm text-muted-foreground">
                You can only assign roles lower than your own.
              </p>
            )}
          </div>

          <div className="flex items-center justify-between rounded-lg border p-4">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <Scissors className="h-4 w-4 text-muted-foreground" />
                <Label htmlFor="isServiceProvider" className="font-medium">Takes bookings</Label>
              </div>
              <p className="text-sm text-muted-foreground">
                Turn on for someone who provides services (e.g. haircuts, makeup), so clients can book this person.
              </p>
            </div>
            <Switch id="isServiceProvider" checked={isServiceProvider} onCheckedChange={setIsServiceProvider} />
          </div>
        </CardContent>
      </Card>

      <NewStaffBranches rows={otherBranches} value={extraBranches} onChange={setExtraBranches} />

      <Card>
        <CardHeader>
          <CardTitle>Account Security</CardTitle>
          <CardDescription>
            Set a password for the staff member to login
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <PasswordField
              id="password"
              label="Password *"
              placeholder="Enter password"
              registration={register("password")}
              error={errors.password?.message}
              hint="Must be at least 8 characters with uppercase, lowercase, and number"
            />
            <PasswordField id="confirmPassword" label="Confirm Password *" placeholder="Confirm password" registration={register("confirmPassword")} error={errors.confirmPassword?.message} />
          </div>
        </CardContent>
      </Card>

      <div className="flex gap-4">
        <Button
          type="button"
          variant="outline"
          onClick={() => router.back()}
          disabled={isSubmitting}
        >
          Cancel
        </Button>
        <Button type="submit" disabled={isSubmitting || availableRoles.length === 0 || existing !== null}>
          {isSubmitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          Create Staff Member
        </Button>
      </div>
    </form>
  );
}

import type { ReactElement } from "react";
import { getUserPermissionOverrides } from "@/lib/actions/permission";
import { UserPermissionsEditor } from "./user-permissions-editor";

/** The profile's permission overrides, for someone allowed to manage this person's permissions. */
export async function UserPermissionsSection({ userId }: { userId: string }): Promise<ReactElement | null> {
  const result = await getUserPermissionOverrides(userId);
  if (!result.success) return null;
  return <UserPermissionsEditor data={result.data} />;
}


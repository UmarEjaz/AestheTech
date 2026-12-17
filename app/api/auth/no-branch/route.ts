import { redirect } from "next/navigation";
import { auth, signOut } from "@/lib/auth";

/**
 * Where someone goes once they work at no branch any more (removed from every one, their account switched off, or
 * their branches closed): signs them out and says why on the sign-in page. Anyone who still has a branch is just
 * sent back to the dashboard, so a link here can't sign out someone who works somewhere.
 */
export async function GET(): Promise<void> {
  const session = await auth();
  if (session?.user?.salonId || session?.user?.isPlatformAdmin) redirect("/dashboard");
  await signOut({ redirectTo: "/login?reason=no-branch" });
}

// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { useState, type ReactElement, type ReactNode } from "react";
import { render, screen, fireEvent } from "@testing-library/react";

// Switching branch must start every dashboard page fresh. Pages copy what the server sent into their own
// state (a staff list, a form's chosen role), and without a fresh start they kept showing the old branch's
// list, or a role that doesn't exist at the new branch (an empty role box).

type FakeSession = { user: { salonId: string | null; salonRoleId: string; isSuperAdmin: boolean; isPlatformAdmin: boolean; id: string } };
const { session, mockRedirect } = vi.hoisted(() => ({
  session: { current: { user: { salonId: "main", salonRoleId: "r1", isSuperAdmin: false, isPlatformAdmin: false, id: "u1" } } as FakeSession },
  mockRedirect: vi.fn((_url: string): never => {
    throw new Error("NEXT_REDIRECT");
  }),
}));
vi.mock("next/navigation", () => ({ redirect: (url: string) => mockRedirect(url) }));
vi.mock("@/components/layout/branch-moved-notice", () => ({ BranchMovedNotice: (): null => null }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => session.current) }));
vi.mock("@/lib/permissions", () => ({ getPermissionsForRole: vi.fn(async () => []) }));
vi.mock("@/lib/actions/modules", () => ({ getDisabledModulesForSalon: vi.fn(async () => []) }));
vi.mock("@/lib/effective-actor", () => ({ getEffectiveActor: (u: { id: string }): { userId: string } => ({ userId: u.id }) }));
vi.mock("@/lib/prisma", () => ({ prisma: { roleDefinition: { findMany: vi.fn(async () => []) } } }));
vi.mock("@/components/layout/dashboard-layout", () => ({ DashboardLayout: ({ children }: { children: ReactNode }): ReactElement => <div>{children}</div> }));

import DashboardLayout from "./layout";

/** Stands in for a page that keeps what it was first given in its own state. */
function Page({ initial }: { initial: string }): ReactElement {
  const [shown, setShown] = useState(initial);
  return <button onClick={() => setShown(`${shown}!`)}>{shown}</button>;
}

describe("dashboard layout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    session.current = { user: { salonId: "main", salonRoleId: "r1", isSuperAdmin: false, isPlatformAdmin: false, id: "u1" } };
  });

  it("starts the page fresh when the branch changes, and keeps it on the same branch", async () => {
    const { rerender } = render(await DashboardLayout({ children: <Page initial="Main staff" /> }));
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByRole("button").textContent).toBe("Main staff!");

    // Same branch, new data: the page keeps its own state (no needless reset)
    rerender(await DashboardLayout({ children: <Page initial="Main staff (refreshed)" /> }));
    expect(screen.getByRole("button").textContent).toBe("Main staff!");

    session.current.user.salonId = "downtown";
    rerender(await DashboardLayout({ children: <Page initial="Downtown staff" /> }));
    expect(screen.getByRole("button").textContent).toBe("Downtown staff");
  });

  it("signs out someone who now works at no branch (removed everywhere, or their account switched off)", async () => {
    session.current.user.salonId = null;
    await expect(DashboardLayout({ children: null })).rejects.toThrow("NEXT_REDIRECT");
    expect(mockRedirect).toHaveBeenCalledWith("/api/auth/no-branch");
  });

  it("lets in a super admin without a branch", async () => {
    session.current.user = { ...session.current.user, salonId: null, isPlatformAdmin: true, isSuperAdmin: true };
    await expect(DashboardLayout({ children: null })).resolves.toBeTruthy();
    expect(mockRedirect).not.toHaveBeenCalled();
  });
});

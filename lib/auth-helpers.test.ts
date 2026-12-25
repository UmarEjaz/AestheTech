// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

// Every server action's sign-in check judges the person by their place at their branch as it is now, not as
// remembered when they signed in: removing someone from a branch, deactivating them, or changing their role takes
// effect on their very next action.

const { mockAuth, findMany, mockHasPermission } = vi.hoisted(() => ({ mockAuth: vi.fn(), findMany: vi.fn(), mockHasPermission: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ auth: (): unknown => mockAuth() }));
vi.mock("@/lib/prisma", () => ({ prisma: { userSalon: { findMany: (...a: unknown[]): unknown => findMany(...a) } } }));
vi.mock("@/lib/permissions", () => ({ hasPermission: (...a: unknown[]): unknown => mockHasPermission(...a) }));
vi.mock("@/lib/actions/modules", () => ({ isModuleEnabled: vi.fn(async () => true) }));

import { checkAuth, checkAuthBasic, checkSignedIn } from "./auth-helpers";

const signedIn = (over: object = {}): object => ({ user: { id: "sara", salonId: "south", salonRole: "admin", salonRoleId: "r_admin", isSuperAdmin: false, ...over } });

beforeEach((): void => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue(signedIn());
  findMany.mockResolvedValue([{ salonId: "south", roleDefinitionId: "r_admin", roleDefinition: { slug: "admin" } }]);
  mockHasPermission.mockResolvedValue(true);
});

describe("checkAuth", () => {
  it("looks up their place at the branch they're using, as it is now", async () => {
    expect(await checkAuth("appointments:view")).toEqual({ userId: "sara", role: "admin", roleId: "r_admin", salonId: "south", isSuperAdmin: false });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: "sara", isActive: true, salon: { isActive: true }, user: { isActive: true } } })); // the same read the session makes
  });

  it("refuses someone removed from the branch, or deactivated, since signing in", async () => {
    findMany.mockResolvedValue([]);
    expect(await checkAuth("appointments:view")).toBeNull();
    expect(await checkAuthBasic()).toBeNull();
    expect(mockHasPermission).not.toHaveBeenCalled();
  });

  it("judges them by the role they have now, not the one they signed in with", async () => {
    findMany.mockResolvedValue([{ salonId: "north", roleDefinitionId: "r_admin", roleDefinition: { slug: "admin" } }, { salonId: "south", roleDefinitionId: "r_staff", roleDefinition: { slug: "staff" } }]);
    mockHasPermission.mockImplementation(async (roleId: string) => roleId === "r_admin");
    expect(await checkAuth("staff:update")).toBeNull(); // demoted from Admin meanwhile
    expect(mockHasPermission).toHaveBeenCalledWith("r_staff", "staff:update", false, "south", "sara");
    expect(await checkAuthBasic()).toMatchObject({ role: "staff", roleId: "r_staff" });
  });

  it("takes a super admin supporting a salon as they are (they aren't a member there)", async () => {
    mockAuth.mockResolvedValue(signedIn({ id: "root", isSuperAdmin: true, salonRole: null, salonRoleId: null, impersonation: { mode: "PLATFORM", expiresAt: Date.now() + 60_000 } }));
    expect(await checkAuth("settings:manage")).toMatchObject({ userId: "root", isSuperAdmin: true });
    expect(findMany).not.toHaveBeenCalled();
  });

  it("refuses when no one is signed in", async () => {
    mockAuth.mockResolvedValue(null);
    expect(await checkAuth("appointments:view")).toBeNull();
    expect(findMany).not.toHaveBeenCalled();
  });

  it("judges someone a super admin is acting as by that person's place now", async () => {
    mockAuth.mockResolvedValue(signedIn({ id: "root", isSuperAdmin: true, impersonation: { mode: "AS_USER", actingAsUserId: "sara", expiresAt: Date.now() + 60_000 } }));
    findMany.mockResolvedValue([]); // Sara was removed from South meanwhile
    expect(await checkAuth("appointments:view")).toBeNull();
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ userId: "sara" }) }));
  });
});

describe("checkSignedIn", () => {
  it("is only who's signed in and their branch, so someone removed from that branch can still switch to another", async () => {
    findMany.mockResolvedValue([]);
    expect(await checkSignedIn()).toEqual({ userId: "sara", role: "admin", roleId: "r_admin", salonId: "south", isSuperAdmin: false });
    expect(findMany).not.toHaveBeenCalled();
    mockAuth.mockResolvedValue(null);
    expect(await checkSignedIn()).toBeNull();
  });
});

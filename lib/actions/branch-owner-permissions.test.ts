import { describe, it, expect, vi, beforeEach } from "vitest";

// The organization's owner may set a branch Owner's own permissions at that branch (Owner against Owner
// would otherwise tie and refuse), but never a co-owner's. Anyone else still needs to outrank the person.

const { db, mockCheckAuth, mockCanManageRole, mockOrgOwnerOver } = vi.hoisted(() => ({
  mockCheckAuth: vi.fn(),
  mockCanManageRole: vi.fn(),
  mockOrgOwnerOver: vi.fn(),
  db: {
    userSalon: { findUnique: vi.fn() },
    permission: { findMany: vi.fn() },
    rolePermission: { findMany: vi.fn() },
    userPermission: { findMany: vi.fn(), deleteMany: vi.fn(), createMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: () => mockCheckAuth() }));
vi.mock("@/lib/redis", () => ({ invalidatePermissionCache: vi.fn(), invalidateUserPermissionCache: vi.fn() }));
vi.mock("@/lib/actions/audit", () => ({ logAudit: vi.fn() }));
vi.mock("@/lib/user-account-guard", () => ({ mayManagePersonHere: (...a: unknown[]) => mockOrgOwnerOver(...a) })); // co-owner first, then rank or org owner
vi.mock("@/lib/permissions", () => ({
  canManageRole: (...a: unknown[]) => mockCanManageRole(...a),
  getPermissionSet: vi.fn(async () => ["appointments:view"]),
}));

import { clearUserPermissionOverrides, updateUserPermissions } from "./permission";

const refused = { success: false, error: "You cannot modify permissions for this user" };
const revokeReports = { userId: "branchOwner", overrides: [{ permissionCode: "appointments:view", overrideType: "REVOKE" as const }] };

beforeEach((): void => {
  vi.clearAllMocks();
  mockCheckAuth.mockResolvedValue({ userId: "orgOwner", role: "owner", roleId: "owner", salonId: "north", isSuperAdmin: false });
  db.userSalon.findUnique.mockResolvedValue({ roleDefinitionId: "owner", isActive: true, roleDefinition: { name: "Owner" } });
  db.permission.findMany.mockResolvedValue([{ id: "p1", code: "appointments:view" }]);
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  mockCanManageRole.mockResolvedValue(false); // Owner against Owner ties
});

describe("permission overrides for a branch's Owner", () => {
  it("the organization's owner may set them", async () => {
    mockOrgOwnerOver.mockResolvedValue(true);
    expect(await updateUserPermissions(revokeReports)).toEqual({ success: true, data: null });
    expect(mockOrgOwnerOver).toHaveBeenCalledWith(expect.objectContaining({ userId: "orgOwner", salonId: "north" }), "branchOwner", "owner");
    expect(db.userPermission.createMany).toHaveBeenCalled();
  });

  it("and clear them", async () => {
    mockOrgOwnerOver.mockResolvedValue(true);
    expect(await clearUserPermissionOverrides("branchOwner")).toEqual({ success: true, data: null });
  });

  it("anyone who doesn't own the organization (or a co-owner's case) is still refused", async () => {
    mockOrgOwnerOver.mockResolvedValue(false);
    expect(await updateUserPermissions(revokeReports)).toEqual(refused);
    expect(await clearUserPermissionOverrides("branchOwner")).toEqual(refused);
    expect(db.userPermission.deleteMany).not.toHaveBeenCalled();
  });
});

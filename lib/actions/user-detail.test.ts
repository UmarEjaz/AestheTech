import { describe, it, expect, vi, beforeEach } from "vitest";

// A staff profile shows their recent appointments (clients and times) only to someone who may see appointments;
// anyone else who can see staff gets only how many there are.

const { db, mockHasPermission } = vi.hoisted(() => ({
  mockHasPermission: vi.fn(),
  db: {
    user: { findUnique: vi.fn() },
    userSalon: { findFirst: vi.fn() },
    appointment: { findMany: vi.fn(), count: vi.fn() },
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: vi.fn(async () => ({ userId: "me", role: "admin", roleId: "r_admin", salonId: "north", isSuperAdmin: false })), checkAuthBasic: vi.fn() }));
vi.mock("@/lib/permissions", () => ({ canManageRole: vi.fn(async () => true), hasPermission: (...a: unknown[]) => mockHasPermission(...a) }));
vi.mock("./audit", () => ({ logAudit: vi.fn() }));
const mockModuleOn = vi.fn(async (): Promise<boolean> => true);
vi.mock("./modules", () => ({ isModuleEnabled: (...a: unknown[]) => mockModuleOn(...(a as [])) }));
vi.mock("./branch", () => ({ getOrgRootSalonId: vi.fn(), getOrganizationSalonIds: vi.fn() }));
vi.mock("@/lib/effective-actor", () => ({}));
vi.mock("@/lib/user-account-guard", () => ({ accountChangeRefusal: vi.fn(), changesSharedDetails: vi.fn(), isOrgOwnerOver: vi.fn() }));
vi.mock("@/lib/staff-identity", () => ({ everyBranchRefusal: vi.fn(), lockOrgPeople: vi.fn(), orgUserWithPhone: vi.fn(), phoneTaken: vi.fn() }));
vi.mock("@/lib/branch-authority", () => ({ ownBookingsSwitchable: vi.fn(), branchPlaceRefusal: vi.fn(), loadOrg: vi.fn(), lockStaffPlaces: vi.fn() }));
vi.mock("@/lib/super-admin", () => ({ isSuperAdminEmail: (): boolean => false }));
vi.mock("bcryptjs", () => ({ default: { hash: vi.fn() } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { getUserById } from "./user";

beforeEach((): void => {
  vi.clearAllMocks();
  db.user.findUnique.mockResolvedValue({ id: "emma", firstName: "Emma", lastName: "Wilson", email: "e@x.com", phone: null, isActive: true, createdAt: new Date(), updatedAt: new Date(), schedules: [], _count: { sales: 0 } });
  db.userSalon.findFirst.mockResolvedValue({ roleDefinitionId: "r_staff", isServiceProvider: true, roleDefinition: { slug: "staff", name: "Staff", color: "#000", isSystem: true } });
  db.appointment.findMany.mockResolvedValue([{ id: "a1" }]);
  db.appointment.count.mockResolvedValue(7);
});

describe("getUserById", () => {
  it("lists recent appointments for someone who may see appointments", async () => {
    mockHasPermission.mockResolvedValue(true);
    const result = await getUserById("emma");
    expect(result.success && result.data.appointments).toEqual([{ id: "a1" }]);
    expect(mockHasPermission).toHaveBeenCalledWith("r_admin", "appointments:view", false, "north", "me");
  });

  it("gives only how many when Appointments is switched off at this branch, even with permission to see appointments", async () => {
    mockHasPermission.mockResolvedValue(true);
    mockModuleOn.mockResolvedValueOnce(false);
    const result = await getUserById("emma");
    expect(result.success && result.data.appointments).toEqual([]);
    expect(mockModuleOn).toHaveBeenCalledWith("north", "appointments");
    expect(db.appointment.findMany).not.toHaveBeenCalled();
  });

  it("gives only how many to someone who can see staff but not appointments (no clients or times)", async () => {
    mockHasPermission.mockResolvedValue(false);
    const result = await getUserById("emma");
    expect(result.success && result.data.appointments).toEqual([]);
    expect(result.success && result.data._count.appointments).toBe(7);
    expect(db.appointment.findMany).not.toHaveBeenCalled();
  });
});

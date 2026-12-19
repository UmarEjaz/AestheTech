import { describe, it, expect, vi, beforeEach } from "vitest";

// "Add staff" can start the new person at other branches too, each with its own role and bookings. Each
// extra branch is checked with the signed-in person's role at THAT branch, and one refusal adds nothing.

const { db, mockCheckAuth, mockRefusal } = vi.hoisted(() => ({
  mockCheckAuth: vi.fn(),
  mockRefusal: vi.fn(),
  db: {
    user: { findUnique: vi.fn(), create: vi.fn() },
    userSalon: { findMany: vi.fn(), createMany: vi.fn() },
    salon: { findUnique: vi.fn() },
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: () => mockCheckAuth(), checkAuthBasic: () => mockCheckAuth() }));
vi.mock("@/lib/permissions", () => ({ canManageRole: vi.fn(async () => true), hasPermission: vi.fn(async () => true) }));
vi.mock("@/lib/user-account-guard", () => ({ accountChangeRefusal: vi.fn(), changesSharedDetails: vi.fn(), isOrgOwnerOver: vi.fn() }));
vi.mock("@/lib/branch-authority", () => ({
  loadOrg: vi.fn(async () => ({ rootId: "main", branches: [{ id: "main", name: "Main", parentSalonId: null }, { id: "north", name: "North", parentSalonId: "main" }] })),
  branchPlaceRefusal: (...a: unknown[]) => mockRefusal(...a),
}));
const { mockSamePhone, mockLockPeople } = vi.hoisted(() => ({ mockSamePhone: vi.fn(async (..._a: unknown[]): Promise<object | null> => null), mockLockPeople: vi.fn() }));
vi.mock("@/lib/staff-identity", () => ({
  orgUserWithPhone: (...a: unknown[]) => mockSamePhone(...a),
  phoneTaken: (p: { firstName: string; lastName: string }): string => `This phone number already belongs to ${p.firstName} ${p.lastName}.`,
  everyBranchRefusal: vi.fn(),
  lockOrgPeople: (...a: unknown[]) => mockLockPeople(...a),
}));
vi.mock("@/lib/super-admin", () => ({ isSuperAdminEmail: (): boolean => false }));
vi.mock("./branch", () => ({ getOrgRootSalonId: vi.fn(async () => "main"), getOrganizationSalonIds: vi.fn(async () => ["main", "north"]) }));
vi.mock("./audit", () => ({ logAudit: vi.fn() }));
vi.mock("./modules", () => ({ isModuleEnabled: vi.fn(async () => true) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("bcryptjs", () => ({ default: { hash: vi.fn(async () => "hashed") } }));

import { createUser } from "./user";

const form = { firstName: "Ali", lastName: "Raza", email: "ali@example.com", password: "Passw0rdOK", confirmPassword: "Passw0rdOK", role: "r_staff", isServiceProvider: true };

beforeEach((): void => {
  vi.clearAllMocks();
  mockCheckAuth.mockResolvedValue({ userId: "u1", role: "owner", roleId: "r_owner", salonId: "main", isSuperAdmin: false });
  db.user.findUnique.mockResolvedValue(null);
  db.salon.findUnique.mockResolvedValue({ maxStaff: null });
  db.user.create.mockResolvedValue({ id: "ali" });
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  mockRefusal.mockResolvedValue(null);
});

describe("adding staff at more than one branch", () => {
  it("starts them here and at each branch ticked, with that branch's role and bookings", async () => {
    const result = await createUser({ ...form, otherBranches: [{ salonId: "north", roleId: "r_north_recep", isServiceProvider: false }] });
    expect(result).toEqual({ success: true, data: { id: "ali" } });
    expect(mockRefusal).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1" }), expect.objectContaining({ rootId: "main" }), { userId: null, current: null }, { salonId: "north", roleId: "r_north_recep", isServiceProvider: false });
    expect(db.userSalon.createMany).toHaveBeenCalledWith({
      data: [
        { userId: "ali", salonId: "main", roleDefinitionId: "r_staff", isServiceProvider: true },
        { userId: "ali", salonId: "north", roleDefinitionId: "r_north_recep", isServiceProvider: false },
      ],
    });
    expect(db.user.create.mock.calls[0][0].data).not.toHaveProperty("isServiceProvider"); // bookings live on each branch
  });

  it("adds nothing when one branch is refused", async () => {
    mockRefusal.mockResolvedValue("You can only give someone a role lower than yours at North.");
    expect(await createUser({ ...form, otherBranches: [{ salonId: "north", roleId: "r_admin", isServiceProvider: true }] }))
      .toEqual({ success: false, error: "You can only give someone a role lower than yours at North." });
    expect(db.user.create).not.toHaveBeenCalled();
  });

  it("ignores this branch and repeats in the list", async () => {
    const north = { salonId: "north", roleId: "r_staff_n", isServiceProvider: true };
    await createUser({ ...form, otherBranches: [{ salonId: "main", roleId: "r_admin", isServiceProvider: true }, north, north] });
    expect(mockRefusal).toHaveBeenCalledTimes(1);
    expect(db.userSalon.createMany.mock.calls[0][0].data).toHaveLength(2);
  });

  it("with no other branches, starts them here only", async () => {
    await createUser(form);
    expect(db.userSalon.createMany).toHaveBeenCalledWith({ data: [{ userId: "ali", salonId: "main", roleDefinitionId: "r_staff", isServiceProvider: true }] });
  });

  it("refuses a phone number someone in the organization already has, and makes no account", async () => {
    mockSamePhone.mockResolvedValueOnce({ id: "james", firstName: "James", lastName: "Brown" });
    expect(await createUser({ ...form, phone: "0300 1234567" })).toEqual({ success: false, error: "This phone number already belongs to James Brown." });
    // Checked inside the save, after taking the organization's lock, so two saves at once can't both pass
    expect(mockLockPeople).toHaveBeenCalledWith(db, "main");
    expect(mockSamePhone).toHaveBeenCalledWith(["main", "north"], "0300 1234567", undefined, db);
    expect(mockLockPeople.mock.invocationCallOrder[0]).toBeLessThan(mockSamePhone.mock.invocationCallOrder[0]);
    expect(db.user.create).not.toHaveBeenCalled();
  });
});

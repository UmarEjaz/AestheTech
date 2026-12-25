import { describe, it, expect, vi, beforeEach } from "vitest";

// The platform's super-admin email is reserved: no salon can create a staff account with it, or change
// someone's email to it. Otherwise that account would be taken over (and its salon memberships removed)
// the first time the super admin signs in. It's refused with the ordinary "already exists" message, so
// it doesn't reveal whose address it is.

const RESERVED = "platform@example.invalid";
const { db, mockCheckAuth } = vi.hoisted(() => ({
  mockCheckAuth: vi.fn(),
  db: {
    user: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    userSalon: { findFirst: vi.fn() },
    salon: { findUnique: vi.fn() },
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: () => mockCheckAuth(), checkAuthBasic: () => mockCheckAuth() }));
vi.mock("@/lib/permissions", () => ({ canManageRole: vi.fn(async () => true), hasPermission: vi.fn(async () => true) }));
vi.mock("@/lib/user-account-guard", () => ({ accountChangeRefusal: vi.fn(async () => null), changesSharedDetails: vi.fn(() => true), isOrgOwnerOver: vi.fn(async () => false) }));
vi.mock("@/lib/super-admin", () => ({ isSuperAdminEmail: (e: string | null | undefined): boolean => e?.toLowerCase() === RESERVED }));
vi.mock("./branch", () => ({ getOrgRootSalonId: vi.fn(async () => "north"), getOrganizationSalonIds: vi.fn(async () => ["north"]) }));
vi.mock("./audit", () => ({ logAudit: vi.fn() }));
vi.mock("./modules", () => ({ isModuleEnabled: vi.fn(async () => true) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("bcryptjs", () => ({ default: { hash: vi.fn(async () => "hashed") } }));

import { createUser, updateUser } from "./user";

const taken = { success: false, error: "A user with this email already exists" };

beforeEach((): void => {
  vi.clearAllMocks();
  mockCheckAuth.mockResolvedValue({ userId: "u1", role: "owner", roleId: "r_owner", salonId: "north", isSuperAdmin: false });
  db.salon.findUnique.mockResolvedValue({ maxStaff: null });
});

describe("the super admin's email is reserved", () => {
  it("can't be used for a new staff account, even in different capitals", async () => {
    db.user.findUnique.mockResolvedValue(null); // no account has it yet
    const input = { firstName: "Sam", lastName: "Lee", email: "Platform@Example.invalid", password: "Passw0rdOK", confirmPassword: "Passw0rdOK", role: "r_staff" };
    expect(await createUser(input)).toEqual(taken);
    expect(db.user.create).not.toHaveBeenCalled();
  });

  it("can't be given to someone by editing their email", async () => {
    db.user.findUnique.mockImplementation(async ({ where }: { where: { id?: string; email?: string } }) =>
      where.id ? { id: "s1", email: "sam@example.com", firstName: "Sam", lastName: "Lee", isSuperAdmin: false, salonId: "north" } : null
    );
    db.userSalon.findFirst.mockResolvedValue({ roleDefinitionId: "r_staff", roleDefinition: { slug: "staff" } });
    expect(await updateUser({ id: "s1", firstName: "Sam", lastName: "Lee", email: RESERVED, role: "r_staff" })).toEqual(taken);
    expect(db.user.update).not.toHaveBeenCalled();
  });
});

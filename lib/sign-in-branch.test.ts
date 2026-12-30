import { describe, it, expect, vi, beforeEach } from "vitest";

// A person's role lives only on their membership at each branch. The user row just remembers the branch
// they last used, so sign-in, switching branch and the super admin's salon page all read roles from there.

const { mockCheckAuth, mockAuth, db } = vi.hoisted(() => ({
  mockCheckAuth: vi.fn(),
  mockAuth: vi.fn(),
  db: {
    user: { update: vi.fn() },
    userSalon: { findUnique: vi.fn() },
    salon: { findUnique: vi.fn() },
  },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/auth-helpers", () => ({ checkSignedIn: () => mockCheckAuth() })); // switching needs only who is signed in
vi.mock("@/lib/auth", () => ({ auth: () => mockAuth() }));
vi.mock("@/lib/redis", () => ({ cacheGet: vi.fn(), cacheSet: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/actions/audit", () => ({ logAudit: vi.fn() }));

import { pickSignInBranch } from "@/lib/sign-in-branch";
import { switchSalon } from "@/lib/actions/salon-switch";
import { getSalonById } from "@/lib/actions/salon";

beforeEach((): void => {
  vi.clearAllMocks();
  mockCheckAuth.mockResolvedValue({ userId: "u1", role: "staff", roleId: "r1", salonId: "north", isSuperAdmin: false });
});

describe("where sign-in lands", () => {
  const north = { salonId: "north", roleDefinitionId: "north_staff" };
  const south = { salonId: "south", roleDefinitionId: "south_admin" };

  it("the branch they last used, with their role there", () => {
    expect(pickSignInBranch("south", [north, south])).toBe(south);
  });

  it("another branch they still work at, when they no longer work at the last one (or it closed)", () => {
    expect(pickSignInBranch("east", [north, south])).toBe(north);
    expect(pickSignInBranch(null, [south])).toBe(south);
  });

  it("nowhere, when they work at no open branch", () => {
    expect(pickSignInBranch("north", [])).toBeNull();
  });
});

describe("switching branch", () => {
  it("only remembers the branch, and answers with their role there", async () => {
    db.userSalon.findUnique.mockResolvedValue({ isActive: true, roleDefinitionId: "south_admin", salon: { isActive: true }, roleDefinition: { slug: "admin" } });
    expect(await switchSalon("south")).toEqual({ success: true, data: { salonId: "south", role: "admin" } });
    expect(db.user.update).toHaveBeenCalledWith({ where: { id: "u1" }, data: { salonId: "south" } });
  });

  it("refuses a branch they don't work at, and remembers nothing", async () => {
    db.userSalon.findUnique.mockResolvedValue(null);
    expect(await switchSalon("south")).toEqual({ success: false, error: "You do not have access to this salon" });
    expect(db.user.update).not.toHaveBeenCalled();
  });
});

describe("the super admin's salon page", () => {
  it("lists the people who work there, with their role there", async () => {
    mockAuth.mockResolvedValue({ user: { isSuperAdmin: true } });
    const joined = new Date("2026-01-02T00:00:00Z");
    db.salon.findUnique.mockResolvedValue({
      id: "north",
      name: "North",
      userSalons: [
        {
          roleDefinition: { slug: "admin", name: "Admin", color: "#3B82F6" },
          user: { id: "s1", firstName: "Sam", lastName: "Lee", email: "sam@example.com", phone: null, isActive: true, createdAt: joined },
        },
      ],
    });
    const result = await getSalonById("north");
    const query = db.salon.findUnique.mock.calls[0][0];
    expect(query.include.userSalons.where).toEqual({ isActive: true, user: { isSuperAdmin: false } }); // current members, not super admins
    expect(result).toEqual({
      success: true,
      data: {
        id: "north",
        name: "North",
        users: [
          { id: "s1", firstName: "Sam", lastName: "Lee", email: "sam@example.com", phone: null, role: "admin", roleName: "Admin", roleColor: "#3B82F6", isActive: true, createdAt: joined },
        ],
      },
    });
  });

  it("is for super admins only", async () => {
    mockAuth.mockResolvedValue({ user: { isSuperAdmin: false } });
    expect(await getSalonById("north")).toEqual({ success: false, error: "You don't have permission to do this." });
    expect(db.salon.findUnique).not.toHaveBeenCalled();
  });
});

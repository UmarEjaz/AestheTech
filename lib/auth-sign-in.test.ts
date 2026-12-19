import { describe, it, expect, vi, beforeEach } from "vitest";

// The real sign-in check in lib/auth.ts (the Credentials `authorize`), against a fake database. A person's
// role comes only from their membership at the branch they land at.

const { findUnique, compare, config } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  compare: vi.fn(),
  config: { current: null as null | { providers: Array<{ authorize: (c: Record<string, string>) => Promise<unknown> }> } },
}));
vi.mock("@prisma/client", () => ({ PrismaClient: class { user = { findUnique }; } }));
vi.mock("bcryptjs", () => ({ default: { compare } }));
vi.mock("next-auth/providers/credentials", () => ({ default: (options: unknown) => options }));
vi.mock("next-auth", () => ({
  default: (c: NonNullable<typeof config.current>) => {
    config.current = c;
    return { handlers: {}, signIn: vi.fn(), signOut: vi.fn(), auth: vi.fn() };
  },
}));
vi.mock("@/lib/super-admin", () => ({ isSuperAdminEmail: () => false, verifySuperAdminPassword: vi.fn(), findOrCreateSuperAdminUser: vi.fn() }));

import "./auth";

const signIn = (): Promise<unknown> => config.current!.providers[0].authorize({ email: "sam@example.com", password: "pw" });
const sam = { id: "s1", email: "sam@example.com", password: "hash", firstName: "Sam", lastName: "Lee", isActive: true, isSuperAdmin: false };
const at = (salonId: string, roleDefinitionId: string, slug: string): object => ({ salonId, roleDefinitionId, roleDefinition: { slug } });

beforeEach((): void => {
  vi.clearAllMocks();
  compare.mockResolvedValue(true);
});

describe("signing in", () => {
  it("looks only at active memberships at open branches, oldest first", async () => {
    findUnique.mockResolvedValue({ ...sam, salonId: "north", userSalons: [at("north", "r_staff", "staff")] });
    await signIn();
    expect(findUnique).toHaveBeenCalledWith({
      where: { email: "sam@example.com" },
      include: {
        userSalons: {
          where: { isActive: true, salon: { isActive: true } },
          select: { salonId: true, roleDefinitionId: true, roleDefinition: { select: { slug: true } } },
          orderBy: { createdAt: "asc" },
        },
      },
    });
  });

  it("lands at the branch they last used, with their role there", async () => {
    findUnique.mockResolvedValue({ ...sam, salonId: "south", userSalons: [at("north", "r_staff", "staff"), at("south", "r_admin", "admin")] });
    expect(await signIn()).toEqual(expect.objectContaining({ id: "s1", salonId: "south", salonRole: "admin", salonRoleId: "r_admin", isSuperAdmin: false }));
  });

  it("lands at a branch they still work at when they no longer work at the last one", async () => {
    findUnique.mockResolvedValue({ ...sam, salonId: "east", userSalons: [at("north", "r_staff", "staff")] });
    expect(await signIn()).toEqual(expect.objectContaining({ salonId: "north", salonRole: "staff", salonRoleId: "r_staff" }));
  });

  it("is refused when they work at no open branch", async () => {
    findUnique.mockResolvedValue({ ...sam, salonId: "north", userSalons: [] });
    expect(await signIn()).toBeNull();
  });

  it("is refused for a deactivated account or a wrong password", async () => {
    findUnique.mockResolvedValue({ ...sam, isActive: false, salonId: "north", userSalons: [at("north", "r_staff", "staff")] });
    expect(await signIn()).toBeNull();
    findUnique.mockResolvedValue({ ...sam, salonId: "north", userSalons: [at("north", "r_staff", "staff")] });
    compare.mockResolvedValue(false);
    expect(await signIn()).toBeNull();
  });

  it("lets a super admin with no membership in, outside any salon", async () => {
    findUnique.mockResolvedValue({ ...sam, isSuperAdmin: true, salonId: "north", userSalons: [] });
    expect(await signIn()).toEqual(expect.objectContaining({ isSuperAdmin: true, salonId: null, salonRole: null, salonRoleId: null }));
  });
});

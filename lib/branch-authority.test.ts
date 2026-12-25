import { describe, it, expect, vi, beforeEach } from "vitest";

// What someone may do about staff at ONE branch is judged by their own role at THAT branch, never by their
// role at the branch they're signed in to. The organization's owner manages staff everywhere in it, but not
// a co-owner. Roles rank owner 100 > admin 80 > staff 50 here.

const LEVELS: Record<string, number> = { owner: 100, admin: 80, staff: 50, recep: 40 };
const { db, mockHasPermission } = vi.hoisted(() => ({
  mockHasPermission: vi.fn(),
  db: {
    userSalon: { findMany: vi.fn(), findFirst: vi.fn() },
    roleDefinition: { findFirst: vi.fn() },
    salon: { findUnique: vi.fn(), findMany: vi.fn() },
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/permissions", () => ({
  hasPermission: (...a: unknown[]) => mockHasPermission(...a),
  canManageRole: vi.fn(async (manager: string | null, target: string) => manager !== null && (LEVELS[manager] ?? 0) > (LEVELS[target] ?? 0)),
}));

import { bookingsSwitchableAt, branchAuthorities, branchPlaceRefusal, mayAssignRole, mayManageMember, type Org } from "./branch-authority";

const org: Org = {
  rootId: "main",
  branches: [
    { id: "main", name: "Main", parentSalonId: null },
    { id: "north", name: "North", parentSalonId: "main" },
    { id: "south", name: "South", parentSalonId: "main" },
  ],
};
const member = (salonId: string, roleId: string, slug = roleId, isSystem = roleId === "owner"): object => ({ salonId, roleDefinitionId: roleId, roleDefinition: { slug, isSystem } });
const actor = { userId: "me", isSuperAdmin: false };

beforeEach((): void => {
  vi.clearAllMocks();
  mockHasPermission.mockResolvedValue(true);
  db.roleDefinition.findFirst.mockResolvedValue({ id: "staff" });
  db.userSalon.findFirst.mockResolvedValue(null); // nobody is a co-owner
});

describe("branchAuthorities", () => {
  it("uses the actor's own role at each branch, and nothing at a branch they don't work at", async () => {
    db.userSalon.findMany.mockResolvedValue([member("north", "owner", "owner", false), member("south", "staff")]);
    const a = await branchAuthorities(actor, "main", ["north", "south", "main"]);
    expect(a.get("north")).toMatchObject({ roleId: "owner", manages: true, orgOwner: false });
    expect(a.get("south")).toMatchObject({ roleId: "staff", manages: true });
    expect(a.get("main")).toMatchObject({ roleId: null, manages: false });
  });

  it("needs edit-staff permission at that branch", async () => {
    db.userSalon.findMany.mockResolvedValue([member("north", "admin")]);
    mockHasPermission.mockResolvedValue(false);
    expect((await branchAuthorities(actor, "main", ["north"])).get("north")?.manages).toBe(false);
    expect(mockHasPermission).toHaveBeenCalledWith("admin", "staff:update", false, "north", "me");
  });

  it("gives the organization's owner every branch, even one they were never added to", async () => {
    db.userSalon.findMany.mockResolvedValue([member("main", "owner")]);
    const a = await branchAuthorities(actor, "main", ["north", "south"]);
    expect(a.get("south")).toMatchObject({ roleId: "owner", orgOwner: true, manages: true });
  });

  it("doesn't count a custom role called owner at the main salon", async () => {
    db.userSalon.findMany.mockResolvedValue([member("main", "custom", "owner", false)]);
    expect((await branchAuthorities(actor, "main", ["north"])).get("north")).toMatchObject({ orgOwner: false, manages: false });
  });

  it("lets a super admin manage every branch without looking anything up", async () => {
    const a = await branchAuthorities({ userId: "sa", isSuperAdmin: true }, "main", ["north"]);
    expect(a.get("north")?.superAdmin).toBe(true);
    expect(db.userSalon.findMany).not.toHaveBeenCalled();
  });
});

describe("mayAssignRole and mayManageMember", () => {
  const at = (roleId: string | null, extra: object = {}): Parameters<typeof mayAssignRole>[0] => ({ salonId: "north", roleId, orgOwner: false, superAdmin: false, manages: roleId !== null, ...extra });

  it("gives and manages only roles below the actor's own there", async () => {
    expect(await mayAssignRole(at("admin"), "staff")).toBe(true);
    expect(await mayAssignRole(at("admin"), "admin")).toBe(false);
    expect(await mayManageMember(at("admin"), "staff", false)).toBe(true);
    expect(await mayManageMember(at("admin"), "owner", false)).toBe(false);
  });

  it("refuses at a branch where they can't manage staff", async () => {
    expect(await mayAssignRole(at("admin", { manages: false }), "staff")).toBe(false);
    expect(await mayManageMember(at(null), "staff", false)).toBe(false);
  });

  it("the organization's owner manages a branch's Owner, but not a co-owner, and gives roles below Owner", async () => {
    const owner = at("owner", { orgOwner: true });
    expect(await mayManageMember(owner, "owner", false)).toBe(true);
    expect(await mayManageMember(owner, "owner", true)).toBe(false);
    expect(await mayAssignRole(owner, "admin")).toBe(true);
    expect(await mayAssignRole(owner, "owner")).toBe(false);
  });
});

describe("branchPlaceRefusal", () => {
  const add = { salonId: "north", roleId: "admin", isServiceProvider: true };

  it("refuses an Owner of South making someone an Admin at North, where they have no role (the old gap)", async () => {
    db.userSalon.findMany.mockResolvedValue([member("south", "owner", "owner", false)]);
    expect(await branchPlaceRefusal(actor, org, { userId: "sara", current: null }, add)).toBe("You can only give someone a role lower than yours at North.");
  });

  it("allows it for someone who outranks that role at North", async () => {
    db.userSalon.findMany.mockResolvedValue([member("north", "owner", "owner", false)]);
    expect(await branchPlaceRefusal(actor, org, { userId: "sara", current: null }, add)).toBeNull();
  });

  it("refuses changing someone at North whose role there isn't below the actor's", async () => {
    db.userSalon.findMany.mockResolvedValue([member("north", "admin")]);
    const current = { roleDefinitionId: "admin", roleDefinition: { slug: "admin", isSystem: false } };
    expect(await branchPlaceRefusal(actor, org, { userId: "sara", current }, { ...add, roleId: "admin", isServiceProvider: false }))
      .toBe("You can only make this change for someone with a lower role than yours at North.");
  });

  it("refuses a branch outside the organization, and a role that doesn't exist there", async () => {
    expect(await branchPlaceRefusal(actor, org, { userId: "sara", current: null }, { ...add, salonId: "elsewhere" })).toBe("That branch is not in your organization");
    db.roleDefinition.findFirst.mockResolvedValue(null);
    expect(await branchPlaceRefusal(actor, org, { userId: "sara", current: null }, add)).toBe("Invalid role");
    expect(db.roleDefinition.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "admin", isActive: true, OR: [{ salonId: null }, { salonId: "north" }] } }));
  });

  describe("your own row", () => {
    const mine = (slug: string): { userId: string; current: { roleDefinitionId: string; roleDefinition: { slug: string; isSystem: boolean } } } =>
      ({ userId: "me", current: { roleDefinitionId: slug, roleDefinition: { slug, isSystem: slug === "owner" } } });

    it("can't add yourself to a branch or change your own role", async () => {
      db.userSalon.findMany.mockResolvedValue([member("main", "owner")]);
      expect(await branchPlaceRefusal(actor, org, { userId: "me", current: null }, add)).toMatch(/can't change your own branches or role/);
      expect(await branchPlaceRefusal(actor, org, mine("staff"), { ...add, roleId: "admin" })).toMatch(/can't change your own branches or role/);
    });

    it("an Owner there may switch their own bookings; anyone else may not", async () => {
      db.userSalon.findMany.mockResolvedValue([member("north", "owner")]);
      expect(await branchPlaceRefusal(actor, org, mine("owner"), { salonId: "north", roleId: "owner", isServiceProvider: false, currentBookable: true })).toBeNull();
      db.userSalon.findMany.mockResolvedValue([member("north", "staff")]);
      expect(await branchPlaceRefusal(actor, org, mine("staff"), { salonId: "north", roleId: "staff", isServiceProvider: false, currentBookable: true }))
        .toBe("You can't change whether you take bookings. Ask the owner to change it for you.");
    });
  });
});

describe("bookingsSwitchableAt", () => {
  const person = (userId: string, roleId: string): object => ({ userId, roleDefinitionId: roleId, roleDefinition: { slug: roleId, isSystem: roleId === "owner" } });

  it("lists only those the actor outranks there, never a co-owner, and themselves only as an Owner", async () => {
    db.salon.findUnique.mockResolvedValue({ id: "north", parentSalonId: "main" });
    db.userSalon.findMany
      .mockResolvedValueOnce([member("north", "admin")]) // the actor's own roles
      .mockResolvedValueOnce([person("me", "admin"), person("emma", "staff"), person("olivia", "admin"), person("boss", "owner"), person("zoe", "staff")])
      .mockResolvedValueOnce([{ userId: "boss" }]); // co-owners
    expect(await bookingsSwitchableAt(actor, "north")).toEqual(["emma", "zoe"]);
    // Deactivated accounts are left out: switching their bookings on wouldn't bring them back
    expect(db.userSalon.findMany.mock.calls[1][0].where).toEqual({ salonId: "north", isActive: true, user: { isSuperAdmin: false, isActive: true } });
  });

  it("gives the organization's owner everyone but a co-owner, themselves included", async () => {
    db.salon.findUnique.mockResolvedValue({ id: "north", parentSalonId: "main" });
    db.userSalon.findMany
      .mockResolvedValueOnce([member("main", "owner")])
      .mockResolvedValueOnce([person("me", "admin"), person("emma", "staff"), person("partner", "owner")])
      .mockResolvedValueOnce([{ userId: "me" }, { userId: "partner" }]);
    expect(await bookingsSwitchableAt(actor, "north")).toEqual(["me", "emma"]);
  });

  it("is nobody for someone who can't manage staff there, and looks only at their own row", async () => {
    db.salon.findUnique.mockResolvedValue({ id: "north", parentSalonId: "main" });
    db.userSalon.findMany.mockResolvedValueOnce([member("north", "staff")]).mockResolvedValueOnce([person("me", "staff")]).mockResolvedValueOnce([]);
    mockHasPermission.mockResolvedValue(false);
    expect(await bookingsSwitchableAt(actor, "north")).toEqual([]);
    expect(db.userSalon.findMany.mock.calls[1][0].where).toMatchObject({ salonId: "north", userId: "me" });
  });

  it('still lists a branch Owner themselves after "manage staff" was taken away from them, and nobody else', async () => {
    db.salon.findUnique.mockResolvedValue({ id: "north", parentSalonId: "main" });
    db.userSalon.findMany.mockResolvedValueOnce([member("north", "owner")]).mockResolvedValueOnce([person("me", "owner")]).mockResolvedValueOnce([]);
    mockHasPermission.mockResolvedValue(false);
    expect(await bookingsSwitchableAt(actor, "north")).toEqual(["me"]);
  });
});


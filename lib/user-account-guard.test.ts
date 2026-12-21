import { describe, it, expect, vi, beforeEach } from "vitest";

const { memberships, membershipFind, roleDefs, salonFind, userFind } = vi.hoisted(() => ({
  memberships: vi.fn(),
  membershipFind: vi.fn(),
  roleDefs: vi.fn(),
  salonFind: vi.fn(),
  userFind: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({
  prisma: { userSalon: { findMany: memberships, findFirst: membershipFind }, roleDefinition: { findMany: roleDefs }, salon: { findUnique: salonFind }, user: { findUnique: userFind } },
}));
vi.mock("@/lib/redis", () => ({ cacheGet: vi.fn(async () => null), cacheSet: vi.fn() }));
const { mockLock } = vi.hoisted(() => ({ mockLock: vi.fn() }));
vi.mock("@/lib/branch-authority", () => ({ lockStaffPlaces: (...a: unknown[]): unknown => mockLock(...a) }));

import { accountChangeRefusal, accountRefusalWhileHeld, changesSharedDetails, isOrgOwnerOver, mayManagePersonHere } from "./user-account-guard";

// Bob is the actor, Alice the person whose account he wants to change. "main" is the organization's main
// salon; "north" and "south" are its branches. Higher level = more senior.
const SALONS: Record<string, { name: string; parentSalonId: string | null }> = {
  main: { name: "Main", parentSalonId: null },
  north: { name: "North", parentSalonId: "main" },
  south: { name: "South", parentSalonId: "main" },
  rival: { name: "Rival", parentSalonId: null }, // another organization's main salon
};
// A custom (non-system) role can carry any slug, even "owner"; only the system Owner role counts as owner.
const CUSTOM: Record<string, string> = { north_lead: "north_lead", fake_owner: "owner" };
const member = (userId: string, salonId: string, roleDefinitionId: string): object => ({
  userId,
  salonId,
  roleDefinitionId,
  roleDefinition: { slug: CUSTOM[roleDefinitionId] ?? roleDefinitionId, isSystem: !(roleDefinitionId in CUSTOM) },
  salon: SALONS[salonId],
});
// Bob is signed in at North unless a test says otherwise.
const bob = { userId: "bob", salonId: "north", isSuperAdmin: false };
const alice = { id: "alice", firstName: "Alice" };
const refusedAt = (branch: string): string =>
  `Alice also works at ${branch}, where you either don't have a role or your role isn't higher than Alice's. Only someone with a higher role than Alice at every branch Alice works at can make this change.`;

beforeEach((): void => {
  vi.clearAllMocks();
  // Each salon's hierarchy: the system roles, plus North's own custom "north_lead" role.
  roleDefs.mockImplementation(async ({ where }: { where: { OR?: Array<{ salonId: string | null }> } }) => [
    { id: "owner", hierarchyLevel: 100 },
    { id: "admin", hierarchyLevel: 75 },
    { id: "staff", hierarchyLevel: 50 },
    ...(where.OR?.some((w) => w.salonId === "north") ? [{ id: "north_lead", hierarchyLevel: 90 }] : []),
    ...(where.OR?.some((w) => w.salonId === "main") ? [{ id: "fake_owner", hierarchyLevel: 60 }] : []),
  ]);
});

describe("accountRefusalWhileHeld", () => {
  it("holds both people's places in a fixed order before deciding, then decides through the save (a role given meanwhile counts)", async () => {
    const order: string[] = [];
    mockLock.mockImplementation(async (_tx: unknown, id: string) => void order.push(`lock ${id}`));
    const tx = { userSalon: { findMany: vi.fn(async () => (order.push("read"), [member("bob", "north", "admin"), member("alice", "north", "staff"), member("alice", "main", "admin")])) }, roleDefinition: { findMany: vi.fn((q: never) => roleDefs.getMockImplementation()!(q)) } };
    expect(await accountRefusalWhileHeld(tx as never, bob, alice)).toBe(refusedAt("Main"));
    expect(order).toEqual(["lock alice", "lock bob", "read"]); // sorted, so two saves can't wait on each other
    expect(mockLock.mock.calls.every(([t]) => t === tx)).toBe(true);
    expect(memberships).not.toHaveBeenCalled();
  });

  it("holds only the person for a super admin (who is never refused)", async () => {
    mockLock.mockReset();
    expect(await accountRefusalWhileHeld({} as never, { ...bob, isSuperAdmin: true }, alice)).toBeNull();
    expect(mockLock.mock.calls.map(([, id]) => id)).toEqual(["alice"]);
  });
});

describe("accountChangeRefusal", () => {
  it("inside a save, reads where they work and the role levels through it, not a second connection", async () => {
    const tx = { userSalon: { findMany: vi.fn(async () => [member("bob", "north", "admin"), member("alice", "north", "staff")]) }, roleDefinition: { findMany: vi.fn((q: never) => roleDefs.getMockImplementation()!(q)) } };
    expect(await accountChangeRefusal(bob, alice, tx as never)).toBeNull();
    expect(tx.userSalon.findMany).toHaveBeenCalled();
    expect(memberships).not.toHaveBeenCalled(); // the shared connection's reads
    expect(tx.roleDefinition.findMany).toHaveBeenCalled(); // the levels too, read fresh (not from the cache)
    expect(roleDefs).not.toHaveBeenCalled();
  });

  it("refuses a branch admin taking over someone who is an admin at the main salon, naming it", async () => {
    memberships.mockResolvedValue([member("bob", "north", "admin"), member("alice", "north", "staff"), member("alice", "main", "admin")]);
    expect(await accountChangeRefusal(bob, alice)).toBe(refusedAt("Main"));
  });

  it("refuses when the actor works at that other branch too, but isn't above the person there", async () => {
    memberships.mockResolvedValue([
      member("bob", "north", "admin"),
      member("bob", "south", "staff"),
      member("alice", "north", "staff"),
      member("alice", "south", "staff"),
    ]);
    expect(await accountChangeRefusal(bob, alice)).toBe(refusedAt("South"));
  });

  it("allows it when the actor outranks the person at every branch the person works at", async () => {
    memberships.mockResolvedValue([
      member("bob", "north", "admin"),
      member("bob", "south", "admin"),
      member("alice", "north", "staff"),
      member("alice", "south", "staff"),
    ]);
    expect(await accountChangeRefusal(bob, alice)).toBeNull();
    // Active memberships count, at any branch, deactivated branches included (no salon filter, on purpose).
    expect(memberships).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: { in: ["bob", "alice"] }, isActive: true } }));
  });

  it("lets the organization's owner manage staff at a branch they were never added to", async () => {
    memberships.mockResolvedValue([member("bob", "main", "owner"), member("alice", "south", "admin")]);
    expect(await accountChangeRefusal(bob, alice)).toBeNull();
  });

  it("lets the organization's owner manage someone who made themselves Owner of a branch", async () => {
    memberships.mockResolvedValue([member("bob", "main", "owner"), member("alice", "main", "admin"), member("alice", "north", "owner")]);
    expect(await accountChangeRefusal({ ...bob, salonId: "main" }, alice)).toBeNull();
  });

  it("names the other branch when both it and the actor's own branch refuse, whatever order the rows come in", async () => {
    // Bob owns the organization but is signed in at North as admin; Alice is staff at North and co-owns Main.
    const rows = [member("bob", "main", "owner"), member("bob", "north", "admin"), member("alice", "north", "staff"), member("alice", "main", "owner")];
    for (const order of [rows, [...rows].reverse()]) {
      memberships.mockResolvedValue(order);
      expect(await accountChangeRefusal(bob, alice)).toBe(refusedAt("Main"));
    }
  });

  it("doesn't let one owner of the organization change another owner's account", async () => {
    memberships.mockResolvedValue([member("bob", "main", "owner"), member("alice", "main", "owner")]);
    expect(await accountChangeRefusal(bob, alice)).toBe(refusedAt("Main"));
  });

  it("doesn't count a custom role that happens to be called owner", async () => {
    memberships.mockResolvedValue([member("bob", "main", "fake_owner"), member("alice", "south", "staff")]);
    expect(await accountChangeRefusal(bob, alice)).toBe(refusedAt("South"));
  });

  it("gives another organization's owner no say", async () => {
    memberships.mockResolvedValue([member("bob", "rival", "owner"), member("alice", "south", "staff")]);
    expect(await accountChangeRefusal(bob, alice)).toBe(refusedAt("South"));
  });

  it("says it plainly when the block is at the branch the actor is in (their role there changed since sign-in)", async () => {
    memberships.mockResolvedValue([member("bob", "north", "staff"), member("alice", "north", "staff")]);
    expect(await accountChangeRefusal(bob, alice)).toBe("You can only make this change for someone with a lower role than yours.");
  });

  it("doesn't give a branch's own owner a say over the other branches", async () => {
    memberships.mockResolvedValue([member("bob", "north", "owner"), member("alice", "north", "staff"), member("alice", "south", "staff")]);
    expect(await accountChangeRefusal(bob, alice)).toBe(refusedAt("South"));
  });

  it("judges each branch by its own roles: North's custom role means nothing at South", async () => {
    // north_lead outranks staff at North, but South has no such role, so it can't count there.
    memberships.mockResolvedValue([
      member("bob", "north", "north_lead"),
      member("bob", "south", "north_lead"),
      member("alice", "north", "staff"),
      member("alice", "south", "staff"),
    ]);
    expect(await accountChangeRefusal(bob, alice)).toBe(refusedAt("South"));
  });

  it("refuses changing your own account through it (no one outranks themselves)", async () => {
    memberships.mockResolvedValue([member("alice", "main", "admin")]);
    expect(await accountChangeRefusal({ userId: "alice", salonId: "north", isSuperAdmin: false }, alice)).toBe(refusedAt("Main"));
  });

  it("refuses someone who works at no branch at all", async () => {
    memberships.mockResolvedValue([member("bob", "main", "owner")]);
    expect(await accountChangeRefusal(bob, alice)).toBe(refusedAt("another branch"));
  });

  it("lets a super admin through without looking anything up", async () => {
    expect(await accountChangeRefusal({ userId: "sa", salonId: "north", isSuperAdmin: true }, alice)).toBeNull();
    expect(memberships).not.toHaveBeenCalled();
  });
});

describe("isOrgOwnerOver", () => {
  beforeEach((): void => {
    salonFind.mockImplementation(async ({ where }: { where: { id: string } }) => (SALONS[where.id] ? { id: where.id, ...SALONS[where.id] } : null));
    userFind.mockResolvedValue({ isSuperAdmin: false });
  });

  it("looks at the salon itself when it is the main salon", async () => {
    memberships.mockResolvedValue([{ userId: "bob" }]);
    expect(await isOrgOwnerOver("bob", "alice", "main")).toBe(true);
    expect(memberships).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ salonId: "main" }) }));
  });

  it("is false over a super admin, even one an old record lists at a branch", async () => {
    memberships.mockResolvedValue([{ userId: "bob" }]);
    userFind.mockResolvedValue({ isSuperAdmin: true });
    expect(await isOrgOwnerOver("bob", "sa", "north")).toBe(false);
  });

  it("is true for the owner of the branch's organization over anyone who doesn't co-own it", async () => {
    memberships.mockResolvedValue([{ userId: "bob" }]);
    expect(await isOrgOwnerOver("bob", "alice", "north")).toBe(true);
    // Looks for system-Owner memberships at the MAIN salon, not the branch.
    expect(memberships).toHaveBeenCalledWith({
      where: { salonId: "main", userId: { in: ["bob", "alice"] }, isActive: true, roleDefinition: { isSystem: true, slug: "owner" } },
      select: { userId: true },
    });
  });

  it("is false over a co-owner", async () => {
    memberships.mockResolvedValue([{ userId: "bob" }, { userId: "alice" }]);
    expect(await isOrgOwnerOver("bob", "alice", "north")).toBe(false);
  });

  it("is false for anyone who doesn't own the organization", async () => {
    memberships.mockResolvedValue([]);
    expect(await isOrgOwnerOver("bob", "alice", "north")).toBe(false);
  });

  it("is false for an unknown salon", async () => {
    expect(await isOrgOwnerOver("bob", "alice", "nowhere")).toBe(false);
    expect(memberships).not.toHaveBeenCalled();
  });
});

describe("changesSharedDetails", () => {
  const now = { firstName: "Sara", lastName: "Khan", email: "sara@example.com", phone: "+1 555 0100", isActive: true };
  it("counts only the details sent: one left out isn't being changed", () => {
    expect(changesSharedDetails(now, { firstName: "Sara" })).toBe(false);
    expect(changesSharedDetails(now, { phone: "+1 555 0100" })).toBe(false);
    expect(changesSharedDetails(now, { phone: "" })).toBe(true); // cleared
    expect(changesSharedDetails(now, { lastName: "Ali" })).toBe(true);
  });
});

describe("mayManagePersonHere", () => {
  const bobOwner = { ...bob, roleId: "owner" };
  beforeEach((): void => {
    salonFind.mockImplementation(async ({ where }: { where: { id: string } }) => (SALONS[where.id] ? { id: where.id, ...SALONS[where.id] } : null));
    userFind.mockResolvedValue({ isSuperAdmin: false });
    memberships.mockResolvedValue([]);
  });

  it("never someone else's co-owner, even with a lower role at this branch: decided before roles are compared", async () => {
    membershipFind.mockResolvedValue({ id: "alice@main" }); // Alice is an Owner of the main salon
    expect(await mayManagePersonHere(bobOwner, "alice", "staff")).toBe(false);
    expect(membershipFind).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ userId: "alice", salonId: "main" }) }));
  });

  it("otherwise a higher role here will do", async () => {
    membershipFind.mockResolvedValue(null);
    expect(await mayManagePersonHere(bobOwner, "alice", "staff")).toBe(true);
    expect(await mayManagePersonHere({ ...bob, roleId: "staff" }, "alice", "admin")).toBe(false);
  });
});

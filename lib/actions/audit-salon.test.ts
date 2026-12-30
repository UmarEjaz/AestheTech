import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Prisma } from "@prisma/client";

// Which salon's audit log an action lands in (see LogAuditParams.salonId): the salon whose data changed.
// The actor below is signed in to branch_b of an organization whose main salon is root.

const { mockLogAudit, mockAccountRefusal, mockOrgOwnerOver, mockCanManageRole, mockCheckAuth, db } = vi.hoisted(() => ({
  mockLogAudit: vi.fn(),
  mockAccountRefusal: vi.fn(),
  mockOrgOwnerOver: vi.fn(),
  mockCanManageRole: vi.fn(),
  mockCheckAuth: vi.fn(),
  db: {
    client: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    serviceCategory: { create: vi.fn() },
    roleDefinition: { findFirst: vi.fn() },
    salon: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn() },
    settings: { create: vi.fn() },
    appointment: { count: vi.fn(async () => 0) }, // no bookings to come, so a branch removal goes ahead
    schedule: { deleteMany: vi.fn() },
    user: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })), delete: vi.fn() },
    userSalon: { findFirst: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), createMany: vi.fn(), update: vi.fn(), upsert: vi.fn() },
    $transaction: vi.fn(),
    $executeRaw: vi.fn(), // the per-person branch lock
    $queryRaw: vi.fn(async () => [{ roleDefinitionId: "role1", isActive: true }]), // their place, held and read again on removal
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("./audit", () => ({ logAudit: (...a: unknown[]) => mockLogAudit(...a) }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: () => mockCheckAuth(), checkAuthBasic: () => mockCheckAuth() }));
// createBranch lives in ./branch, so keep the real module and only fake the organization lookups.
vi.mock("./branch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./branch")>()),
  getOrganizationSalonIds: vi.fn(async () => ["root", "branch_a", "branch_b"]),
  getOrgRootSalonId: vi.fn(async () => "root"),
}));
vi.mock("@/lib/permissions", () => ({
  canManageRole: (...a: unknown[]) => mockCanManageRole(...a),
  hasPermission: vi.fn(async () => true),
  hasAnyPermission: vi.fn(),
}));
vi.mock("@/lib/user-account-guard", async (real) => ({
  ...(await real<typeof import("@/lib/user-account-guard")>()), // the real changesSharedDetails
  accountChangeRefusal: (...a: unknown[]) => mockAccountRefusal(...a),
  accountRefusalWhileHeld: (_tx: unknown, ...a: unknown[]) => mockAccountRefusal(...a), // decided again inside the save, the same way
  isOrgOwnerOver: (...a: unknown[]) => mockOrgOwnerOver(...a),
}));
// Who may change a person's place at a branch has its own tests (staff-branches.test.ts); allow it here.
vi.mock("@/lib/branch-authority", () => ({
  loadOrg: vi.fn(async () => ({ rootId: "root", branches: [{ id: "root", name: "Root", parentSalonId: null }, { id: "branch_a", name: "Branch A", parentSalonId: "root" }, { id: "branch_b", name: "Branch B", parentSalonId: "root" }] })),
  branchAuthorities: vi.fn(async (_a: unknown, _r: string, ids: string[]) => new Map(ids.map((id) => [id, { salonId: id, roleId: "r1", orgOwner: false, superAdmin: false, manages: true }]))),
  branchPlaceRefusal: vi.fn(async () => null),
  mayAssignRole: vi.fn(async () => true),
  mayManageMember: vi.fn(async () => true),
  maySwitchOwnBookings: vi.fn(() => true),
  isCoOwner: vi.fn(async () => false),
  lockStaffPlaces: vi.fn(),
}));
// createBranch seeds the new branch's roles and permissions; not what these tests are about.
vi.mock("@/lib/actions/role", () => ({ seedDefaultSalonRoles: vi.fn() }));
vi.mock("@/lib/seed-permissions", () => ({ seedPermissionsForSalon: vi.fn() }));
vi.mock("./modules", () => ({ isModuleEnabled: vi.fn(async () => true) }));
vi.mock("@/lib/redis", () => ({ invalidateDashboardCache: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("bcryptjs", () => ({ default: { hash: vi.fn(async () => "hashed") } }));

import { createClient, getClient, updateClient, deleteClient, restoreClient } from "./client";
import { createServiceCategory } from "./service-category";
import { assignStaffToBranch, removeStaffFromBranch } from "./staff-transfer";
import { createBranch } from "./branch";
import { changePassword, updateUser, toggleUserActive, deleteUser } from "./user";

/** The salon of the one audit row the action wrote (fails if it wrote none, or more than one). */
const loggedSalon = (): unknown => {
  expect(mockLogAudit).toHaveBeenCalledTimes(1);
  return mockLogAudit.mock.calls[0][0].salonId;
};

/** Every salon in this organization sits under root. */
const orgSalons = (): void => {
  db.salon.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) =>
    where.id ? { id: where.id, parentSalonId: where.id === "root" ? null : "root", name: where.id } : null
  );
};
const staffMember = { id: "s1", salonId: "branch_a", firstName: "Sam", lastName: "Lee", email: "sam@example.com" };

afterEach((): void => {
  vi.restoreAllMocks(); // undo the console.error silencing spy, even when a test fails early
});

beforeEach((): void => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  mockAccountRefusal.mockResolvedValue(null); // allowed
  mockOrgOwnerOver.mockResolvedValue(false);
  mockCanManageRole.mockResolvedValue(true);
  mockCheckAuth.mockResolvedValue({ userId: "u1", role: "OWNER", roleId: "r1", salonId: "branch_b", isSuperAdmin: false });
});

describe("audit rows land in the salon whose data changed", () => {
  it("a new client: the branch the actor is in, where the client is created", async () => {
    db.client.findUnique.mockResolvedValue(null);
    db.client.create.mockResolvedValue({ id: "c1" });
    const result = await createClient({ firstName: "Jennifer", lastName: "Smith", phone: "5551234567", tags: [] });
    expect(result.success).toBe(true);
    expect(loggedSalon()).toBe("branch_b");
  });

  it("editing another branch's client: that client's own branch", async () => {
    db.client.findFirst.mockResolvedValue({ id: "c1", salonId: "branch_a", firstName: "Jen", lastName: "Smith", phone: null, email: null });
    const result = await updateClient({ id: "c1", firstName: "Jennifer" });
    expect(result.success).toBe(true);
    expect(loggedSalon()).toBe("branch_a");
    // Both dashboards drop the old name: the client's branch, and the one you're using
    const { invalidateDashboardCache } = await import("@/lib/redis");
    expect(vi.mocked(invalidateDashboardCache).mock.calls.map((c) => c[0]).sort()).toEqual(["branch_a", "branch_b"]);
  });

  it("opening a client: looked for across the organization, with upcoming bookings counted from now, not a stale date", async () => {
    db.client.findFirst.mockResolvedValue({ id: "c1", salonId: "branch_a" });
    const before = Date.now();
    expect((await getClient("c1")).success).toBe(true);
    const args = db.client.findFirst.mock.calls[0][0];
    expect(args.where).toMatchObject({ id: "c1", salonId: { in: expect.arrayContaining(["branch_a", "branch_b"]) } });
    expect(args.include.recurringSeries.include.appointments.where.startTime.gte.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("deleting another branch's client: that client's own branch", async () => {
    db.client.findFirst.mockResolvedValue({ id: "c1", salonId: "branch_a", firstName: "Jen", lastName: "Smith", _count: { appointments: 0, sales: 0 } });
    const result = await deleteClient("c1");
    expect(result.success).toBe(true);
    expect(loggedSalon()).toBe("branch_a");
  });

  it("restoring another branch's client: that client's own branch", async () => {
    db.client.findFirst.mockResolvedValue({ id: "c1", salonId: "branch_a", firstName: "Jen", lastName: "Smith" });
    const result = await restoreClient("c1");
    expect(result.success).toBe(true);
    expect(loggedSalon()).toBe("branch_a");
  });

  it("a category, shared by every branch: the main salon", async () => {
    db.serviceCategory.create.mockResolvedValue({ id: "cat1" });
    const result = await createServiceCategory({ name: "Hair" });
    expect(result.success).toBe(true);
    expect(loggedSalon()).toBe("root");
  });

  it("a new branch, created while working in another branch: the main salon", async () => {
    orgSalons();
    db.salon.findUnique.mockImplementationOnce(async () => null); // the slug is free
    db.roleDefinition.findFirst.mockResolvedValue({ id: "owner" });
    db.salon.create.mockResolvedValue({ id: "branch_c" });
    db.userSalon.findMany.mockResolvedValue([{ userId: "u1" }, { userId: "owner2" }]); // the organization's owners
    const result = await createBranch({ name: "North", slug: "north" });
    expect(result.success).toBe(true);
    expect(loggedSalon()).toBe("root");
  });

  describe("who owns a new branch", () => {
    const ownersOfNewBranch = (): string[] =>
      db.userSalon.createMany.mock.calls[0][0].data.map((m: { userId: string; salonId: string }) => {
        expect(m.salonId).toBe("branch_c");
        return m.userId;
      });
    beforeEach((): void => {
      orgSalons();
      db.salon.findUnique.mockImplementationOnce(async () => null); // the slug is free
      db.roleDefinition.findFirst.mockResolvedValue({ id: "owner" });
      db.salon.create.mockResolvedValue({ id: "branch_c" });
      db.userSalon.findMany.mockResolvedValue([{ userId: "owner1" }, { userId: "owner2" }]); // the organization's owners
    });

    it("the organization's owners, plus whoever created it", async () => {
      expect((await createBranch({ name: "North", slug: "north" })).success).toBe(true);
      expect(db.userSalon.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { salonId: "root", isActive: true, roleDefinitionId: "owner", user: { isSuperAdmin: false } } })); // never a super admin
      expect(ownersOfNewBranch()).toEqual(["owner1", "owner2", "u1"]);
    });

    it("leaves out someone removed as owner while it was being created, checked under each owner's lock", async () => {
      db.userSalon.findMany.mockResolvedValueOnce([{ userId: "owner1" }, { userId: "owner2" }]).mockResolvedValueOnce([{ userId: "owner1" }]); // owner2 removed meanwhile
      expect((await createBranch({ name: "North", slug: "north" })).success).toBe(true);
      expect(ownersOfNewBranch()).toEqual(["owner1", "u1"]); // and whoever created it
      const { lockStaffPlaces } = await import("@/lib/branch-authority");
      expect(vi.mocked(lockStaffPlaces).mock.calls.map((c) => c[1])).toEqual(["owner1", "owner2", "u1"]);
    });

    it("an owner who creates it is added once, not twice", async () => {
      db.userSalon.findMany.mockResolvedValue([{ userId: "u1" }, { userId: "owner2" }]);
      expect((await createBranch({ name: "North", slug: "north" })).success).toBe(true);
      expect(ownersOfNewBranch()).toEqual(["u1", "owner2"]);
    });

    it("not a super admin who created it from inside the salon", async () => {
      mockCheckAuth.mockResolvedValue({ userId: "sa", role: "SUPER_ADMIN", roleId: "", salonId: "branch_b", isSuperAdmin: true });
      expect((await createBranch({ name: "North", slug: "north" })).success).toBe(true);
      expect(ownersOfNewBranch()).toEqual(["owner1", "owner2"]);
    });
  });

  describe("staff moving between branches: the branch that changed", () => {
    beforeEach((): void => {
      orgSalons();
      db.roleDefinition.findFirst.mockResolvedValue({ id: "role1", name: "Stylist" });
      db.user.findUnique.mockResolvedValue({ ...staffMember, isActive: true, isSuperAdmin: false });
      db.salon.findMany.mockResolvedValue([{ id: "root" }, { id: "branch_a" }, { id: "branch_b" }]);
      db.userSalon.findFirst.mockResolvedValue({ id: "m1" });
    });

    it("added to a branch for the first time", async () => {
      db.userSalon.findUnique.mockResolvedValue(null);
      db.userSalon.create.mockResolvedValue({ id: "us1" });
      expect((await assignStaffToBranch("s1", "branch_a", "role1")).success).toBe(true);
      expect(loggedSalon()).toBe("branch_a");
    });

    it("added back to a branch they used to work at", async () => {
      db.userSalon.findUnique.mockResolvedValue({ id: "us0", isActive: false });
      db.userSalon.update.mockResolvedValue({ id: "us0" });
      expect((await assignStaffToBranch("s1", "branch_a", "role1")).success).toBe(true);
      expect(loggedSalon()).toBe("branch_a");
    });

    it("removed from a branch", async () => {
      db.userSalon.findUnique.mockResolvedValue({ id: "us1", isActive: true, roleDefinitionId: "role1" });
      db.userSalon.findMany.mockResolvedValue([{ salonId: "root" }]); // their other branch
      expect((await removeStaffFromBranch("s1", "branch_a")).success).toBe(true);
      expect(loggedSalon()).toBe("branch_a");
      // staffMember last used branch_a, so their next sign-in moves to the branch they still work at (no role copied)
      expect(db.user.update).toHaveBeenCalledWith({ where: { id: "s1" }, data: { salonId: "root" } });
    });
  });

  it("changing the password of a staff member who belongs here, even if they last worked elsewhere", async () => {
    db.user.findUnique.mockResolvedValue(staffMember); // last active in branch_a
    db.userSalon.findFirst.mockResolvedValue({ roleDefinitionId: "role1" }); // but a member of branch_b
    const result = await changePassword({ userId: "s1", newPassword: "Passw0rdOK", confirmPassword: "Passw0rdOK" });
    expect(result).toEqual({ success: true, data: undefined });
    expect(db.userSalon.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: "s1", salonId: "branch_b", isActive: true, user: { isSuperAdmin: false } } })); // never a super admin
    expect(mockAccountRefusal).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1", isSuperAdmin: false }), expect.objectContaining({ id: "s1" }));
    expect(db.user.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "s1" } }));
    expect(loggedSalon()).toBe("root"); // an account-wide change: the organization's, logged at its main salon
    expect(mockLogAudit.mock.calls[0][0]).toMatchObject({ userId: "u1" }); // by whoever made it
    expect(mockLogAudit.mock.calls[0][0].details).toEqual({ targetUser: staffMember.email, doneFrom: "branch_b" }); // and from which branch (its name)
  });

  it("made at the main salon (or a salon with no branches), the entry needs no branch named", async () => {
    mockCheckAuth.mockResolvedValue({ userId: "u1", role: "OWNER", roleId: "r1", salonId: "root", isSuperAdmin: false });
    db.salon.findUnique.mockResolvedValueOnce({ name: "Main", parentSalonId: null });
    db.user.findUnique.mockResolvedValue(staffMember);
    db.userSalon.findFirst.mockResolvedValue({ roleDefinitionId: "role1" });
    expect((await changePassword({ userId: "s1", newPassword: "Passw0rdOK", confirmPassword: "Passw0rdOK" })).success).toBe(true);
    expect(loggedSalon()).toBe("root");
    expect(mockLogAudit.mock.calls[0][0].details).toEqual({ targetUser: staffMember.email });
  });
});

describe("when it can't be worked out where an account change is logged", () => {
  it("changes nothing and says so, rather than make a change that goes unlogged", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.user.findUnique.mockResolvedValue({ ...staffMember, isActive: true, _count: { appointmentServices: 0, sales: 0, recurringSeries: 0 } });
    db.userSalon.findFirst.mockResolvedValue({ roleDefinitionId: "role1" });
    const fail = (): void => { db.salon.findUnique.mockRejectedValueOnce(new Error("db down")); };
    const NOT_SAVED = { success: false, error: "Couldn't save the change. Please try again." };
    fail();
    expect(await changePassword({ userId: "s1", newPassword: "Passw0rdOK", confirmPassword: "Passw0rdOK" })).toEqual(NOT_SAVED);
    fail();
    expect(await toggleUserActive("s1", false)).toEqual(NOT_SAVED);
    fail();
    expect(await deleteUser("s1")).toEqual(NOT_SAVED);
    expect(db.user.update).not.toHaveBeenCalled();
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(db.user.delete).not.toHaveBeenCalled();
    expect(mockLogAudit).not.toHaveBeenCalled();
  });
});

describe("staff who last worked at another branch can still be managed here", () => {
  it("editing their profile updates them by id, not by their stale last-active salon", async () => {
    db.user.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) => (where.id ? { ...staffMember, isServiceProvider: false } : null));
    db.userSalon.findFirst.mockResolvedValue({ roleDefinitionId: "role1", roleDefinition: { slug: "staff" } });
    const result = await updateUser({ id: "s1", firstName: "Samuel", lastName: "Lee", email: "sam@example.com", role: "role1" });
    expect(result).toEqual({ success: true, data: { id: "s1" } });
    expect(db.user.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "s1" } }));
    expect(loggedSalon()).toBe("branch_b");
  });

  it("a page loaded earlier that sees them off, while someone switched them back on: switched off, and logged at the main salon", async () => {
    db.user.findUnique.mockResolvedValue({ ...staffMember, isActive: false }); // read as off...
    db.userSalon.findFirst.mockResolvedValue({ roleDefinitionId: "role1" });
    expect(await toggleUserActive("s1", false)).toEqual({ success: true, data: { isActive: false } }); // ...but the write still sets off
    expect(db.user.updateMany).toHaveBeenCalledWith({ where: { id: "s1", isActive: true }, data: { isActive: false } });
    expect(loggedSalon()).toBe("root");
  });

  it("deactivating sets the state asked for, so a page loaded earlier can't switch them back on", async () => {
    db.user.findUnique.mockResolvedValue({ ...staffMember, isActive: false }); // already switched off in another tab
    db.userSalon.findFirst.mockResolvedValue({ roleDefinitionId: "role1" });
    db.user.updateMany.mockResolvedValueOnce({ count: 0 }); // the write itself finds nothing to change
    expect(await toggleUserActive("s1", false)).toEqual({ success: true, data: { isActive: false } });
    expect(db.user.updateMany).toHaveBeenCalledWith({ where: { id: "s1", isActive: true }, data: { isActive: false } });
    expect(mockLogAudit).not.toHaveBeenCalled(); // nothing changed, so nothing is logged
    expect(await toggleUserActive("s1", "false" as unknown as boolean)).toEqual({ success: false, error: "Invalid request" });
  });

  it("editing their profile without a role leaves their role alone", async () => {
    db.user.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) => (where.id ? { ...staffMember, isServiceProvider: false } : null));
    db.userSalon.findFirst.mockResolvedValue({ roleDefinitionId: "role1", roleDefinition: { slug: "staff" } });
    expect((await updateUser({ id: "s1", firstName: "Samuel", lastName: "Lee", email: "sam@example.com" })).success).toBe(true);
    expect(db.userSalon.update).not.toHaveBeenCalled();
  });

  it("changing their role here only changes their role at this branch, whichever branch they sign in at", async () => {
    for (const signsInAt of ["branch_a", "branch_b"]) {
      vi.clearAllMocks();
      db.$transaction.mockImplementation(async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
      db.user.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) =>
        where.id ? { ...staffMember, salonId: signsInAt, isServiceProvider: false } : null
      );
      db.userSalon.findFirst.mockResolvedValue({ roleDefinitionId: "role1", isServiceProvider: false, roleDefinition: { slug: "staff" } });
      expect((await updateUser({ id: "s1", firstName: "Sam", lastName: "Lee", email: "sam@example.com", role: "role2" })).success).toBe(true);
      expect(db.user.update.mock.calls[0][0].data).not.toHaveProperty("roleDefinitionId"); // the user row holds no role
      expect(db.userSalon.update).toHaveBeenCalledWith({ where: { userId_salonId: { userId: "s1", salonId: "branch_b" } }, data: { roleDefinitionId: "role2" } });
    }
  });

  it("renaming yourself isn't decided against your own role (yours to change), inside the save either", async () => {
    db.user.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) => (where.id ? { ...staffMember, id: "u1", isServiceProvider: false } : null));
    db.userSalon.findFirst.mockResolvedValue({ roleDefinitionId: "role1", roleDefinition: { slug: "staff" } });
    mockAccountRefusal.mockResolvedValue("refused");
    expect((await updateUser({ id: "u1", firstName: "Samantha", lastName: "Lee", email: "new@example.com", role: "role1" })).success).toBe(true);
    expect(mockAccountRefusal).not.toHaveBeenCalled();
    expect(db.user.update.mock.calls.at(-1)?.[0].data).toMatchObject({ firstName: "Samantha", email: "new@example.com" });
  });

  it("editing your own profile doesn't need the every-branch check", async () => {
    db.user.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) => (where.id ? { ...staffMember, id: "u1", isServiceProvider: false } : null));
    db.userSalon.findFirst.mockResolvedValue({ roleDefinitionId: "role1", roleDefinition: { slug: "owner" } });
    mockAccountRefusal.mockResolvedValue("refused");
    expect((await updateUser({ id: "u1", firstName: "Sam", lastName: "Lee", email: "sam@example.com", role: "role1" })).success).toBe(true);
    expect(mockAccountRefusal).not.toHaveBeenCalled();
  });
});

describe("account-wide changes need the actor to outrank the person at every branch they work at", () => {
  const keepHistory = "This user has appointments, sales or other records. Please deactivate the account instead of deleting.";
  const higherElsewhere = { success: false, error: "Sam also works at Main, where you either don't have a role or your role isn't higher than Sam's. Only someone with a higher role than Sam at every branch Sam works at can make this change." };

  beforeEach((): void => {
    db.user.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) =>
      where.id ? { ...staffMember, isActive: true, isServiceProvider: false, _count: { appointmentServices: 0, sales: 0, recurringSeries: 0 } } : null
    );
    db.userSalon.findFirst.mockResolvedValue({ roleDefinitionId: "role1", roleDefinition: { slug: "staff" } });
    mockAccountRefusal.mockResolvedValue(higherElsewhere.error); // e.g. an admin elsewhere
  });

  it("won't reset their password", async () => {
    expect(await changePassword({ userId: "s1", newPassword: "Passw0rdOK", confirmPassword: "Passw0rdOK" })).toEqual(higherElsewhere);
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it("won't edit their profile", async () => {
    expect(await updateUser({ id: "s1", firstName: "Samuel", lastName: "Lee", email: "new@example.com", role: "role1" })).toEqual(higherElsewhere);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("won't deactivate them", async () => {
    expect(await toggleUserActive("s1")).toEqual(higherElsewhere);
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it("won't delete them", async () => {
    expect(await deleteUser("s1")).toEqual(higherElsewhere);
    expect(db.user.delete).not.toHaveBeenCalled();
  });

  it("decides again inside the save, so a role given meanwhile at another branch stops each change (nothing written)", async () => {
    const allowedFirst = (): void => void mockAccountRefusal.mockReset().mockResolvedValueOnce(null).mockResolvedValueOnce(higherElsewhere.error);
    db.appointment.count.mockResolvedValue(0);
    allowedFirst();
    expect(await changePassword({ userId: "s1", newPassword: "Passw0rdOK", confirmPassword: "Passw0rdOK" })).toEqual(higherElsewhere);
    allowedFirst();
    expect(await toggleUserActive("s1")).toEqual(higherElsewhere);
    allowedFirst();
    expect(await deleteUser("s1")).toEqual(higherElsewhere);
    allowedFirst();
    expect(await updateUser({ id: "s1", firstName: "Samuel", lastName: "Lee", email: "sam@example.com", role: "role1" })).toEqual(higherElsewhere);
    expect(db.user.update).not.toHaveBeenCalled();
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(db.user.delete).not.toHaveBeenCalled();
    expect(db.$transaction).toHaveBeenCalledTimes(4);
  });

  it("counts their records at every branch before deleting the account", async () => {
    mockAccountRefusal.mockResolvedValue(null);
    db.user.findUnique.mockResolvedValue({ ...staffMember, _count: { appointmentServices: 0, sales: 3, recurringSeries: 0 } }); // sales at branch_a
    expect(await deleteUser("s1")).toEqual({ success: false, error: keepHistory });
    expect(db.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ include: { _count: { select: { appointmentServices: true, sales: true, recurringSeries: true } } } })
    );
    expect(db.user.delete).not.toHaveBeenCalled();
  });

  it("counts a booking handed to someone else as history: it still remembers them, to give it back", async () => {
    mockAccountRefusal.mockResolvedValue(null);
    db.user.findUnique.mockResolvedValue({ ...staffMember, _count: { appointmentServices: 0, sales: 0, recurringSeries: 0 } });
    db.appointment.count.mockResolvedValueOnce(1);
    expect(await deleteUser("s1")).toEqual({ success: false, error: keepHistory });
    expect(db.appointment.count).toHaveBeenCalledWith({ where: { pastStaffIds: { has: "s1" } } });
    expect(db.user.delete).not.toHaveBeenCalled();
  });

  it("says to deactivate instead when other records (e.g. refunds they made) keep the account", async () => {
    mockAccountRefusal.mockResolvedValue(null);
    db.user.delete.mockRejectedValue(new Prisma.PrismaClientKnownRequestError("FK", { code: "P2003", clientVersion: "6" }));
    expect(await deleteUser("s1")).toEqual({ success: false, error: keepHistory });
    expect(mockLogAudit).not.toHaveBeenCalled();
  });
});

describe("the organization's owner and someone who is Owner of a branch", () => {
  beforeEach((): void => {
    db.user.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) =>
      where.id ? { ...staffMember, isActive: true, _count: { appointmentServices: 0, sales: 0, recurringSeries: 0 } } : null
    );
    db.userSalon.findFirst.mockResolvedValue({ roleDefinitionId: "owner", roleDefinition: { slug: "owner" } }); // they are Owner of this branch
    mockCanManageRole.mockResolvedValue(false); // Owner against Owner ties
    db.user.update.mockResolvedValue({ ...staffMember, isActive: false });
    db.user.delete.mockResolvedValue({}); // an earlier test makes it refuse
  });

  const actions: Array<[string, () => Promise<{ success: boolean }>, string]> = [
    ["edit their profile", () => updateUser({ id: "s1", firstName: "Sam", lastName: "Lee", email: "sam@example.com", role: "owner" }), "The owner's profile can only be edited by the owner."],
    ["reset their password", () => changePassword({ userId: "s1", newPassword: "Passw0rdOK", confirmPassword: "Passw0rdOK" }), "You cannot modify this user's password"],
    ["deactivate them", () => toggleUserActive("s1"), "You can only make this change for someone with a lower role than yours."],
    ["delete them", () => deleteUser("s1"), "You can only make this change for someone with a lower role than yours."],
  ];

  it.each(actions)("the organization's owner can still %s", async (_label, run) => {
    mockOrgOwnerOver.mockResolvedValue(true);
    expect(await run()).toEqual(expect.objectContaining({ success: true }));
    expect(mockOrgOwnerOver).toHaveBeenCalledWith("u1", "s1", "branch_b");
  });

  it.each(actions)("another branch Owner can't %s", async (_label, run, refusal) => {
    expect(await run()).toEqual({ success: false, error: refusal });
    expect(db.user.update).not.toHaveBeenCalled();
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(db.user.delete).not.toHaveBeenCalled();
  });
});

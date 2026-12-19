import { describe, it, expect, vi, beforeEach } from "vitest";

// The staff profile's Branches section and "Add Staff" for someone already in the organization: a person's place at each branch (role and
// "can take bookings") is changed with the signed-in person's own role at THAT branch. Here the actor (me)
// owns South only; Sara is Staff at Main and Admin at North. Roles rank owner 100 > admin 80 > staff 50.

const LEVELS: Record<string, number> = { owner: 100, admin: 80, staff: 50 };
const { db, mockCheckAuth, mockLogAudit } = vi.hoisted(() => ({
  mockCheckAuth: vi.fn(),
  mockLogAudit: vi.fn(),
  db: {
    salon: { findUnique: vi.fn(), findMany: vi.fn() },
    user: { findUnique: vi.fn(), update: vi.fn(), findFirst: vi.fn(), findUniqueOrThrow: vi.fn() },
    userSalon: { findMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    roleDefinition: { findMany: vi.fn(), findFirst: vi.fn() },
    appointment: { count: vi.fn() },
    schedule: { deleteMany: vi.fn() },
    $transaction: vi.fn(),
    $executeRaw: vi.fn(), // the per-person branch lock
    $queryRaw: vi.fn(), // the phone match
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: () => mockCheckAuth() }));
const { mockHasPermission } = vi.hoisted(() => ({ mockHasPermission: vi.fn(async (..._a: unknown[]) => true) }));
vi.mock("@/lib/permissions", () => ({
  hasPermission: (...a: unknown[]) => mockHasPermission(...a),
  canManageRole: vi.fn(async (manager: string | null, target: string) => manager !== null && (LEVELS[manager] ?? 0) > (LEVELS[target] ?? 0)),
}));
vi.mock("./audit", () => ({ logAudit: (...a: unknown[]) => mockLogAudit(...a) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { assignStaffToBranch, findExistingStaff, getStaffBranches, removeStaffFromBranch, saveStaffBranch } from "./staff-transfer";

const branches = [
  { id: "main", name: "Main", parentSalonId: null },
  { id: "north", name: "North", parentSalonId: "main" },
  { id: "south", name: "South", parentSalonId: "main" },
];
const role = (id: string): object => ({ id, name: id[0].toUpperCase() + id.slice(1), slug: id, isSystem: id === "owner" });
type Row = { userId: string; salonId: string; roleDefinitionId: string; isServiceProvider?: boolean; isActive?: boolean };
/** Who works where: the actor's rows and Sara's. */
let memberships: Row[] = [];
const toMembership = (m: Row): object => ({
  ...m,
  id: `${m.userId}@${m.salonId}`,
  isActive: m.isActive ?? true,
  isServiceProvider: m.isServiceProvider ?? false,
  roleDefinition: { slug: m.roleDefinitionId, isSystem: m.roleDefinitionId === "owner", name: m.roleDefinitionId },
});
const matches = (m: Row, where: { userId?: string | { in: string[] }; salonId?: string | { in: string[]; not?: string }; isActive?: boolean }): boolean =>
  (where.userId === undefined || (typeof where.userId === "string" ? m.userId === where.userId : where.userId.in.includes(m.userId))) &&
  (where.salonId === undefined ||
    (typeof where.salonId === "string" ? m.salonId === where.salonId : (where.salonId.in?.includes(m.salonId) ?? true) && m.salonId !== where.salonId.not)) &&
  (where.isActive === undefined || (m.isActive ?? true) === where.isActive);

beforeEach((): void => {
  vi.clearAllMocks();
  mockCheckAuth.mockResolvedValue({ userId: "me", role: "owner", roleId: "owner", salonId: "south", isSuperAdmin: false });
  memberships = [
    { userId: "me", salonId: "south", roleDefinitionId: "owner" },
    { userId: "sara", salonId: "main", roleDefinitionId: "staff", isServiceProvider: true },
    { userId: "sara", salonId: "north", roleDefinitionId: "admin" },
  ];
  db.salon.findUnique.mockResolvedValue({ id: "south", parentSalonId: "main" });
  db.salon.findMany.mockResolvedValue(branches);
  db.roleDefinition.findMany.mockResolvedValue([role("owner"), role("admin"), role("staff")]);
  db.roleDefinition.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) => ({ id: where.id }));
  db.user.findUnique.mockResolvedValue({ id: "sara", firstName: "Sara", lastName: "Khan", email: "sara@example.com", isSuperAdmin: false, isActive: true, salonId: "main" });
  db.userSalon.findMany.mockImplementation(async ({ where }: { where: Parameters<typeof matches>[1] }) => memberships.filter((m) => matches(m, where)).map(toMembership));
  db.userSalon.findFirst.mockImplementation(async ({ where }: { where: Parameters<typeof matches>[1] & { roleDefinition?: unknown } }) => {
    const found = memberships.filter((m) => matches(m, where)).filter((m) => !where.roleDefinition || m.roleDefinitionId === "owner");
    return found[0] ? toMembership(found[0]) : null;
  });
  db.userSalon.findUnique.mockImplementation(async ({ where }: { where: { userId_salonId: { userId: string; salonId: string } } }) => {
    const m = memberships.find((x) => x.userId === where.userId_salonId.userId && x.salonId === where.userId_salonId.salonId);
    return m ? toMembership(m) : null;
  });
  db.userSalon.create.mockResolvedValue({ id: "new", isServiceProvider: true });
  db.userSalon.update.mockResolvedValue({ id: "upd", isServiceProvider: true });
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  db.appointment.count.mockResolvedValue(0);
  // Removal holds their place and reads it again: as it is in `memberships` at that moment
  db.$queryRaw.mockImplementation(async (sql: TemplateStringsArray, ...values: unknown[]) =>
    sql.join("").includes("FOR UPDATE") ? memberships.filter((m) => `${m.userId}@${m.salonId}` === values[0]).map((m) => ({ roleDefinitionId: m.roleDefinitionId, isActive: m.isActive ?? true })) : []
  );
});

describe("getStaffBranches", () => {
  it("lists every branch, their place at each, and locks the ones the actor has no say over", async () => {
    const result = await getStaffBranches("sara");
    if (!result.success) throw new Error(result.error);
    const byId = Object.fromEntries(result.data.map((r) => [r.salonId, r]));
    expect(byId.main).toMatchObject({ isMain: true, canEdit: false, membership: { roleId: "staff", isServiceProvider: true } });
    expect(byId.north).toMatchObject({ canEdit: false, membership: { roleId: "admin" } });
    // At South (where the actor is Owner) she doesn't work yet: they can add her, with roles below Owner
    expect(byId.south).toMatchObject({ isCurrent: true, canEdit: true, membership: null });
    expect(byId.south.roles.map((r) => r.id)).toEqual(["admin", "staff"]);
    expect(byId.main.roles).toEqual([]);
  });

  it("lets the organization's owner change every branch, including a branch Owner's place", async () => {
    memberships.push({ userId: "me", salonId: "main", roleDefinitionId: "owner" }, { userId: "sara", salonId: "south", roleDefinitionId: "owner" });
    const result = await getStaffBranches("sara");
    if (!result.success) throw new Error(result.error);
    expect(result.data.every((r) => r.canEdit)).toBe(true);
  });

  it("shows your own rows with only bookings changeable, and only where you're an Owner", async () => {
    const result = await getStaffBranches("me");
    if (!result.success) throw new Error(result.error);
    const south = result.data.find((r) => r.salonId === "south")!;
    expect(south).toMatchObject({ canEdit: true, bookingOnly: true });
    expect(result.data.find((r) => r.salonId === "north")).toMatchObject({ canEdit: false, membership: null });
  });

  it("refuses someone outside the organization", async () => {
    expect(await getStaffBranches("stranger")).toEqual({ success: false, error: "User is not a member of your organization" });
  });
});

describe("saveStaffBranch", () => {
  it("adds them at South with the role and bookings chosen, logged at South", async () => {
    const result = await saveStaffBranch({ userId: "sara", salonId: "south", roleId: "staff", isServiceProvider: true });
    expect(result).toEqual({ success: true, data: { id: "new", isServiceProvider: true } });
    expect(db.userSalon.create).toHaveBeenCalledWith({ data: { userId: "sara", salonId: "south", roleDefinitionId: "staff", isServiceProvider: true, isActive: true }, select: { id: true, isServiceProvider: true } });
    expect(mockLogAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "STAFF_ASSIGNED_TO_BRANCH", salonId: "south" }));
  });

  it("refuses making them Admin at North, where the actor has no role, even though the actor owns South", async () => {
    memberships = memberships.filter((m) => !(m.userId === "sara" && m.salonId === "north"));
    expect(await saveStaffBranch({ userId: "sara", salonId: "north", roleId: "admin", isServiceProvider: false }))
      .toEqual({ success: false, error: "You can only give someone a role lower than yours at North." });
    expect(db.userSalon.create).not.toHaveBeenCalled();
  });

  it("refuses switching their bookings off at Main, where the actor has no say", async () => {
    expect(await saveStaffBranch({ userId: "sara", salonId: "main", roleId: "staff", isServiceProvider: false }))
      .toEqual({ success: false, error: "You can only make this change for someone with a lower role than yours at Main." });
    expect(db.userSalon.update).not.toHaveBeenCalled();
  });

  it("changes their bookings at South only, and logs what it was before", async () => {
    memberships.push({ userId: "sara", salonId: "south", roleDefinitionId: "staff", isServiceProvider: true });
    expect((await saveStaffBranch({ userId: "sara", salonId: "south", roleId: "staff", isServiceProvider: false })).success).toBe(true);
    expect(db.userSalon.update).toHaveBeenCalledWith({ where: { id: "sara@south" }, data: { roleDefinitionId: "staff", isServiceProvider: false, isActive: true }, select: { id: true, isServiceProvider: true } });
    expect(mockLogAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "STAFF_BRANCH_UPDATED", salonId: "south", details: expect.objectContaining({ previousIsServiceProvider: true }) }));
  });

  it("changes only what is sent, so an older page can't undo someone else's change", async () => {
    memberships.push({ userId: "sara", salonId: "south", roleDefinitionId: "admin", isServiceProvider: false });
    expect((await saveStaffBranch({ userId: "sara", salonId: "south", roleId: "staff" })).success).toBe(true);
    expect(db.userSalon.update).toHaveBeenLastCalledWith(expect.objectContaining({ data: { roleDefinitionId: "staff", isActive: true } }));
    expect((await saveStaffBranch({ userId: "sara", salonId: "south", isServiceProvider: true })).success).toBe(true);
    expect(db.userSalon.update).toHaveBeenLastCalledWith(expect.objectContaining({ data: { isServiceProvider: true, isActive: true } }));
  });

  it("a role change keeps a bookings change made meanwhile; a bookings change is refused if their role changed meanwhile", async () => {
    memberships.push({ userId: "sara", salonId: "south", roleDefinitionId: "staff", isServiceProvider: true });
    // Bookings switched off by someone else while the page was open: the role change still goes through, and only the role is written
    db.userSalon.findUnique
      .mockImplementationOnce(async () => toMembership(memberships[memberships.length - 1]))
      .mockResolvedValueOnce({ id: "us9", isActive: true, roleDefinitionId: "staff", isServiceProvider: false });
    db.userSalon.update.mockResolvedValueOnce({ id: "us9", isServiceProvider: false });
    expect(await saveStaffBranch({ userId: "sara", salonId: "south", roleId: "admin", editOnly: true })).toEqual({ success: true, data: { id: "us9", isServiceProvider: false } });
    expect(db.userSalon.update).toHaveBeenLastCalledWith(expect.objectContaining({ data: { roleDefinitionId: "admin", isActive: true } }));
    // ...and the log says what was saved: bookings off, as the other change left it
    const details = mockLogAudit.mock.calls.at(-1)![0].details;
    expect(details).toMatchObject({ roleDefinitionId: "admin", isServiceProvider: false, previousRoleDefinitionId: "staff" });
    expect(details).not.toHaveProperty("previousIsServiceProvider");
    // Their role changed meanwhile: what you may do for them was judged on the old one, so nothing is saved
    db.userSalon.update.mockClear();
    db.userSalon.findUnique
      .mockImplementationOnce(async () => toMembership(memberships[memberships.length - 1]))
      .mockResolvedValueOnce({ id: "us9", isActive: true, roleDefinitionId: "manager", isServiceProvider: true });
    expect(await saveStaffBranch({ userId: "sara", salonId: "south", isServiceProvider: false, editOnly: true }))
      .toEqual({ success: false, error: "Their role or bookings setting changed in the meantime. Refresh the page and try again." });
    expect(db.userSalon.update).not.toHaveBeenCalled();
  });

  it("saves nothing when their place changed while the page was open (e.g. someone removed them)", async () => {
    memberships.push({ userId: "sara", salonId: "south", roleDefinitionId: "staff", isServiceProvider: true });
    db.userSalon.findUnique
      .mockImplementationOnce(async () => toMembership(memberships[memberships.length - 1])) // what the page saw
      .mockResolvedValueOnce({ isActive: false, roleDefinitionId: "staff", isServiceProvider: true }); // removed meanwhile
    expect(await saveStaffBranch({ userId: "sara", salonId: "south", isServiceProvider: false }))
      .toEqual({ success: false, error: "Their role or bookings setting changed in the meantime. Refresh the page and try again." });
    expect(db.$executeRaw).toHaveBeenCalled(); // under the per-person branch lock
    expect(db.userSalon.update).not.toHaveBeenCalled();
  });

  it("refuses a save marked as both an add and an edit", async () => {
    expect(await saveStaffBranch({ userId: "sara", salonId: "south", roleId: "staff", addOnly: true, editOnly: true })).toEqual({ success: false, error: "Invalid request" });
    expect(db.userSalon.update).not.toHaveBeenCalled();
    expect(db.userSalon.create).not.toHaveBeenCalled();
  });

  it("won't bring back a place removed since the page was loaded: an edit is only ever an edit", async () => {
    // Removed before this save was read
    db.userSalon.findUnique.mockResolvedValueOnce({ id: "us9", isActive: false, roleDefinitionId: "staff", isServiceProvider: true });
    expect(await saveStaffBranch({ userId: "sara", salonId: "south", isServiceProvider: false, editOnly: true })).toEqual({ success: false, error: "They no longer work there. Refresh the page and try again." });
    // ...or while it waited for the lock
    memberships.push({ userId: "sara", salonId: "south", roleDefinitionId: "staff", isServiceProvider: true });
    db.userSalon.findUnique
      .mockImplementationOnce(async () => toMembership(memberships[memberships.length - 1]))
      .mockResolvedValueOnce({ id: "us9", isActive: false, roleDefinitionId: "staff", isServiceProvider: true });
    expect(await saveStaffBranch({ userId: "sara", salonId: "south", isServiceProvider: false, editOnly: true })).toEqual({ success: false, error: "They no longer work there. Refresh the page and try again." });
    expect(db.userSalon.update).not.toHaveBeenCalled();
    expect(db.userSalon.create).not.toHaveBeenCalled();
  });

  it("says they already work there when the same add was made a moment before (e.g. Add pressed twice)", async () => {
    db.userSalon.findUnique
      .mockResolvedValueOnce(null) // not there when the page asked
      .mockResolvedValueOnce({ id: "us9", isActive: true, roleDefinitionId: "staff", isServiceProvider: true }); // added meanwhile
    expect(await saveStaffBranch({ userId: "sara", salonId: "south", roleId: "staff", addOnly: true })).toEqual({ success: false, error: "This person already works there." });
    expect(db.userSalon.create).not.toHaveBeenCalled();
    expect(db.userSalon.update).not.toHaveBeenCalled();
  });

  it("re-uses their old row when adding them back, even one left by a removal made meanwhile", async () => {
    db.userSalon.findUnique
      .mockResolvedValueOnce(null) // the page saw no place at South
      .mockResolvedValueOnce({ id: "old", isActive: false, roleDefinitionId: "admin", isServiceProvider: false }); // added and removed since
    expect((await saveStaffBranch({ userId: "sara", salonId: "south", roleId: "staff", isServiceProvider: true })).success).toBe(true);
    expect(db.userSalon.update).toHaveBeenCalledWith({ where: { id: "old" }, data: { roleDefinitionId: "staff", isServiceProvider: true, isActive: true }, select: { id: true, isServiceProvider: true } });
    expect(db.userSalon.create).not.toHaveBeenCalled();
  });

  it("needs a role for a new place, and refuses malformed input", async () => {
    expect(await saveStaffBranch({ userId: "sara", salonId: "south", isServiceProvider: true })).toEqual({ success: false, error: "Pick a role." });
    expect(await saveStaffBranch({ userId: "", salonId: "south", roleId: "staff" })).toEqual({ success: false, error: "Invalid request" });
    expect(await saveStaffBranch({ userId: "sara", salonId: "south", roleId: "staff", isServiceProvider: "yes" as unknown as boolean })).toEqual({ success: false, error: "Invalid request" });
    expect(db.userSalon.create).not.toHaveBeenCalled();
  });

  it("won't add someone whose account is switched off", async () => {
    db.user.findUnique.mockResolvedValue({ id: "sara", firstName: "Sara", lastName: "Khan", email: "s@x", isSuperAdmin: false, isActive: false });
    expect(await saveStaffBranch({ userId: "sara", salonId: "south", roleId: "staff", isServiceProvider: true }))
      .toEqual({ success: false, error: "Reactivate their account before adding them to another branch." });
  });

  it("never touches a super admin", async () => {
    db.user.findUnique.mockResolvedValue({ id: "sa", firstName: "S", lastName: "A", email: "sa@x", isSuperAdmin: true, isActive: true });
    expect(await saveStaffBranch({ userId: "sa", salonId: "south", roleId: "staff", isServiceProvider: true }))
      .toEqual({ success: false, error: "User is not a member of your organization" });
  });
});

describe("adding someone to a branch, and removing them", () => {
  it("Add says so when they already work there", async () => {
    expect(await assignStaffToBranch("sara", "north", "staff")).toEqual({ success: false, error: "This person already works there." });
  });

  it("Add passes on the bookings choice", async () => {
    expect((await assignStaffToBranch("sara", "south", "staff", false)).success).toBe(true);
    expect(db.userSalon.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ isServiceProvider: false }) }));
  });

  it("removing them from North is judged by the actor's role at North, not at South", async () => {
    expect(await removeStaffFromBranch("sara", "north")).toEqual({ success: false, error: "You can only make this change for someone with a lower role than yours at North." });
    memberships.push({ userId: "me", salonId: "north", roleDefinitionId: "owner" });
    expect(await removeStaffFromBranch("sara", "north")).toEqual({ success: true, data: undefined });
    expect(db.userSalon.update).toHaveBeenCalledWith({ where: { id: "sara@north" }, data: { isActive: false } });
    // Her shifts there go too: a leftover one would clash with shifts at her other branches
    expect(db.schedule.deleteMany).toHaveBeenCalledWith({ where: { staffId: "sara", salonId: "north" } });
    // ...under her shift lock, so a shift save at the same moment can't leave one behind
    const shiftLock = db.$executeRaw.mock.calls.findIndex((c) => c.includes("staff-schedule"));
    expect(shiftLock).toBeGreaterThanOrEqual(0);
    expect(db.$executeRaw.mock.invocationCallOrder[shiftLock]).toBeLessThan(db.schedule.deleteMany.mock.invocationCallOrder[0]);
  });

  it("counts their other branches only after taking their lock, so two removals at once can't leave them with none", async () => {
    memberships.push({ userId: "me", salonId: "north", roleDefinitionId: "owner" });
    expect((await removeStaffFromBranch("sara", "north")).success).toBe(true);
    const count = db.userSalon.findMany.mock.calls.findIndex(([a]) => (a as { where: { salonId?: { not?: string } } }).where.salonId?.not === "north");
    expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.userSalon.findMany.mock.invocationCallOrder[count]);
  });

  it("refuses removing their last branch, as counted under the lock", async () => {
    memberships = memberships.filter((m) => !(m.userId === "sara" && m.salonId === "main"));
    memberships.push({ userId: "me", salonId: "north", roleDefinitionId: "owner" });
    expect(await removeStaffFromBranch("sara", "north")).toEqual({ success: false, error: "Cannot remove user from their only salon. They must belong to at least one salon." });
    expect(db.userSalon.update).not.toHaveBeenCalled();
  });

  it("judges the removal again when their role there changed meanwhile, and removes nothing", async () => {
    memberships.push({ userId: "me", salonId: "north", roleDefinitionId: "owner" });
    db.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) => (sql.join("").includes("FOR UPDATE") ? [{ roleDefinitionId: "owner", isActive: true }] : [])); // promoted since
    expect(await removeStaffFromBranch("sara", "north")).toEqual({ success: false, error: "Their role here changed in the meantime. Refresh the page and try again." });
    expect(db.userSalon.update).not.toHaveBeenCalled();
    expect(db.appointment.count).not.toHaveBeenCalled(); // their place is held before bookings are counted
  });

  it("you can't remove yourself from a branch", async () => {
    expect(await removeStaffFromBranch("me", "south")).toEqual({ success: false, error: "You can't change your own branches or role. Ask the owner to change them for you." });
  });
});

describe("removeStaffFromBranch with bookings still to come", () => {
  it("refuses while they have upcoming bookings there, counted under the lock, and says how many", async () => {
    memberships.push({ userId: "me", salonId: "north", roleDefinitionId: "owner" });
    db.appointment.count.mockResolvedValue(3);
    expect(await removeStaffFromBranch("sara", "north")).toEqual({ success: false, error: "Sara still has 3 upcoming bookings at North. Please reassign these bookings to another staff member before removing Sara from North." });
    expect(db.userSalon.update).not.toHaveBeenCalled();
    const where = db.appointment.count.mock.calls[0][0].where;
    expect(where).toMatchObject({ salonId: "north", status: { in: ["SCHEDULED", "CONFIRMED", "IN_PROGRESS"] }, services: { some: { staffId: "sara", active: true } } });
    expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.appointment.count.mock.invocationCallOrder[0]);
  });

  it("words a single booking right", async () => {
    memberships.push({ userId: "me", salonId: "north", roleDefinitionId: "owner" });
    db.appointment.count.mockResolvedValue(1);
    expect(await removeStaffFromBranch("sara", "north")).toEqual({ success: false, error: "Sara still has 1 upcoming booking at North. Please reassign the booking to another staff member before removing Sara from North." });
  });
});

describe("adding someone to a branch", () => {
  it("says they already work there from inside the save, not before it, so a second add can't overwrite the first", async () => {
    memberships.push({ userId: "sara", salonId: "south", roleDefinitionId: "staff" });
    expect(await assignStaffToBranch("sara", "south", "staff")).toEqual({ success: false, error: "This person already works there." });
    expect(db.userSalon.create).not.toHaveBeenCalled();
    expect(db.userSalon.update).not.toHaveBeenCalled();
  });

  it("says nothing about a branch outside your organization", async () => {
    expect(await assignStaffToBranch("sara", "rival", "staff")).toEqual({ success: false, error: "That branch is not in your organization" });
    expect(db.userSalon.findUnique).not.toHaveBeenCalled();
  });
});

describe("Add Staff: is this someone already in the organization?", () => {
  const sara = { id: "sara", firstName: "Sara", lastName: "Khan", isActive: true, userSalons: [{ salonId: "main" }, { salonId: "north" }] };

  it("finds them by email, only in your organization, and never says where they work: only that they don't work here", async () => {
    db.user.findFirst.mockResolvedValue({ id: "sara" });
    db.user.findUniqueOrThrow.mockResolvedValue(sara);
    const result = await findExistingStaff({ email: " Sara@Example.com " });
    // Already at every other branch, so there's nowhere else to add her afterwards
    expect(result).toEqual({ success: true, data: { id: "sara", name: "Sara Khan", firstName: "Sara", matchedBy: "email", worksHere: false, canAddElsewhere: false, isActive: true, here: { id: "south", name: "South" } } });
    expect(db.user.findFirst.mock.calls[0][0].where).toEqual({
      isSuperAdmin: false,
      userSalons: { some: { salonId: { in: ["main", "north", "south"] }, isActive: true } },
      email: { equals: "sara@example.com", mode: "insensitive" },
    });
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it("says yes or no to adding them to another branch afterwards: one you may add staff at, where they aren't yet", async () => {
    db.user.findFirst.mockResolvedValue({ id: "sara" });
    db.user.findUniqueOrThrow.mockResolvedValue({ ...sara, userSalons: [{ salonId: "main" }] });
    const asBranchOwner = await findExistingStaff({ email: "sara@example.com" }); // owner of South only: no say at North
    expect(asBranchOwner.success && asBranchOwner.data?.canAddElsewhere).toBe(false);
    memberships.push({ userId: "me", salonId: "main", roleDefinitionId: "owner" }); // now the organization's owner
    const asOrgOwner = await findExistingStaff({ email: "sara@example.com" });
    expect(asOrgOwner.success && asOrgOwner.data?.canAddElsewhere).toBe(true); // North, where she isn't yet
  });

  it("else by phone, comparing the last 10 digits however it was typed", async () => {
    db.user.findFirst.mockResolvedValue(null);
    db.$queryRaw.mockResolvedValue([{ id: "sara" }]);
    db.user.findUniqueOrThrow.mockResolvedValue(sara);
    const result = await findExistingStaff({ email: "new@example.com", phone: "+92 (300) 123-4567" });
    expect(result.success && result.data?.matchedBy).toBe("phone");
    expect(db.$queryRaw.mock.calls[0]).toContain("3001234567");
  });

  it("asks nothing for an empty or too-short phone, and no email; and needs permission to add staff", async () => {
    expect(await findExistingStaff({ phone: "12-34" })).toEqual({ success: true, data: null });
    expect(db.user.findFirst).not.toHaveBeenCalled();
    mockCheckAuth.mockResolvedValue(null);
    expect(await findExistingStaff({ email: "sara@example.com" })).toEqual({ success: false, error: "You don't have permission to do this." });
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";

// Editing someone else: their role and "can take bookings" here belong to this branch only, so changing them
// needs only this branch's check (the actor outranks them here). Their name, email, phone and active flag are
// shared by every branch they work at, so changing any of those also needs the every-branch check. One save
// that mixes both needs both, and a refusal saves nothing.

const { db, mockCheckAuth, mockRefusal, mockOwnBookings } = vi.hoisted(() => ({
  mockCheckAuth: vi.fn(),
  mockRefusal: vi.fn(),
  mockOwnBookings: vi.fn(),
  db: {
    user: { findUnique: vi.fn(), update: vi.fn() },
    userSalon: { findFirst: vi.fn(), update: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: () => mockCheckAuth(), checkAuthBasic: () => mockCheckAuth() }));
vi.mock("@/lib/permissions", () => ({ canManageRole: vi.fn(async () => true), hasPermission: vi.fn(async () => true) }));
vi.mock("@/lib/user-account-guard", async (real) => ({
  ...(await real<typeof import("@/lib/user-account-guard")>()), // the real changesSharedDetails
  accountChangeRefusal: (...a: unknown[]) => mockRefusal(...a),
  accountRefusalWhileHeld: (_tx: unknown, ...a: unknown[]) => mockRefusal(...a), // decided again inside the save, the same way
  isOrgOwnerOver: vi.fn(async () => false),
}));
const { mockLockPlaces } = vi.hoisted(() => ({ mockLockPlaces: vi.fn() }));
vi.mock("@/lib/branch-authority", () => ({ ownBookingsSwitchable: (...a: unknown[]) => mockOwnBookings(...a), branchPlaceRefusal: vi.fn(), loadOrg: vi.fn(), lockStaffPlaces: (...a: unknown[]) => mockLockPlaces(...a) }));
const { mockSamePhone, mockLockPeople } = vi.hoisted(() => ({ mockSamePhone: vi.fn(async (..._a: unknown[]): Promise<object | null> => null), mockLockPeople: vi.fn() }));
vi.mock("@/lib/staff-identity", () => ({
  orgUserWithPhone: (...a: unknown[]) => mockSamePhone(...a),
  phoneTaken: (p: { firstName: string; lastName: string }): string => `This phone number already belongs to ${p.firstName} ${p.lastName}.`,
  everyBranchRefusal: vi.fn(),
  lockOrgPeople: (...a: unknown[]) => mockLockPeople(...a),
}));
vi.mock("@/lib/super-admin", () => ({ isSuperAdminEmail: (): boolean => false }));
vi.mock("./branch", () => ({ getOrgRootSalonId: vi.fn(async () => "north"), getOrganizationSalonIds: vi.fn(async () => ["north"]) }));
vi.mock("./audit", () => ({ logAudit: vi.fn() }));
vi.mock("./modules", () => ({ isModuleEnabled: vi.fn(async () => true) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("bcryptjs", () => ({ default: { hash: vi.fn(async () => "hashed") } }));

import { updateStaffDetails, updateUser } from "./user";
import { logAudit } from "./audit";

const OTHER_BRANCH = "Sara has a higher role at another branch. Ask the owner to make this change.";
const sara = { id: "s1", firstName: "Sara", lastName: "Khan", email: "sara@example.com", phone: null, isActive: true, isSuperAdmin: false, salonId: "north" };
/** The form as it arrives when nothing was touched: every field sent back unchanged, phone left blank. */
const unchanged = { id: "s1", firstName: "Sara", lastName: "Khan", email: "sara@example.com", phone: "", isActive: true, isServiceProvider: true, role: "r_staff" };

// Their place at this branch as read before a save: Staff, taking bookings
const STAFF_HERE = { roleDefinitionId: "r_staff", isServiceProvider: true, roleDefinition: { slug: "staff" } };

beforeEach((): void => {
  vi.clearAllMocks();
  mockCheckAuth.mockResolvedValue({ userId: "u1", role: "owner", roleId: "r_owner", salonId: "north", isSuperAdmin: false });
  db.user.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) => (where.id ? sara : null));
  db.userSalon.findFirst.mockResolvedValue(STAFF_HERE); // takes bookings here
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  mockRefusal.mockResolvedValue(OTHER_BRANCH); // she outranks the actor somewhere else
});

describe("changing her role or bookings at this branch stays with this branch's check", () => {
  it("a role change is allowed even though the person outranks the actor at another branch", async () => {
    expect(await updateUser({ ...unchanged, role: "r_reception" })).toEqual({ success: true, data: { id: "s1" } });
    expect(mockRefusal).not.toHaveBeenCalled();
    expect(mockSamePhone).not.toHaveBeenCalled(); // her phone didn't change, so it isn't checked
    expect(mockLockPeople).not.toHaveBeenCalled();
    expect(db.userSalon.update).toHaveBeenCalledWith({ where: { userId_salonId: { userId: "s1", salonId: "north" } }, data: { roleDefinitionId: "r_reception" } });
  });

  it("switching off their bookings changes it at this branch only, on their membership here", async () => {
    expect(await updateUser({ ...unchanged, isServiceProvider: false })).toEqual({ success: true, data: { id: "s1" } });
    expect(mockRefusal).not.toHaveBeenCalled();
    expect(db.userSalon.update).toHaveBeenCalledWith({ where: { userId_salonId: { userId: "s1", salonId: "north" } }, data: { isServiceProvider: false } });
    expect(db.user.update.mock.calls[0][0].data).not.toHaveProperty("isServiceProvider"); // not on her account
  });

  it("a save that changes nothing doesn't ask the other branches either", async () => {
    expect((await updateUser(unchanged)).success).toBe(true);
    expect(mockRefusal).not.toHaveBeenCalled();
    expect(db.userSalon.update).not.toHaveBeenCalled();
    expect(mockLockPlaces).not.toHaveBeenCalled(); // nothing about their place here changes
  });

  it("takes turns with the Branches editor, and saves nothing if their role changed meanwhile", async () => {
    expect((await updateUser({ ...unchanged, role: "r_reception" })).success).toBe(true);
    expect(mockLockPlaces).toHaveBeenCalledWith(expect.anything(), "s1");
    db.userSalon.update.mockClear();
    db.user.update.mockClear();
    // Read as Staff before the save, but made a Manager by the time it's their turn
    db.userSalon.findFirst.mockResolvedValueOnce(STAFF_HERE).mockResolvedValueOnce({ roleDefinitionId: "r_manager" });
    expect(await updateUser({ ...unchanged, isServiceProvider: false })).toEqual({ success: false, error: "Their role changed in the meantime. Refresh the page and try again." });
    expect(db.userSalon.update).not.toHaveBeenCalled();
    expect(db.user.update).not.toHaveBeenCalled();
    // Removed from this branch meanwhile: said plainly
    db.userSalon.findFirst.mockResolvedValueOnce(STAFF_HERE).mockResolvedValueOnce(null);
    expect(await updateUser({ ...unchanged, isServiceProvider: false })).toEqual({ success: false, error: "They no longer work at this branch. Refresh the page and try again." });
  });
});

describe("changing anything shared by every branch needs the every-branch check", () => {
  const sharedChanges: Array<[string, Record<string, unknown>]> = [
    ["first name", { firstName: "Sarah" }],
    ["last name", { lastName: "Ali" }],
    ["email", { email: "sara.k@example.com" }],
    ["phone", { phone: "0300 1234567" }],
    ["active", { isActive: false }],
  ];
  it.each(sharedChanges)("%s: refused, nothing saved", async (_label, change) => {
    expect(await updateUser({ ...unchanged, ...change })).toEqual({ success: false, error: OTHER_BRANCH });
    expect(mockRefusal).toHaveBeenCalledTimes(1);
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it("role and email together: refused, and not even the role is saved", async () => {
    expect(await updateUser({ ...unchanged, role: "r_reception", email: "sara.k@example.com" })).toEqual({ success: false, error: OTHER_BRANCH });
    expect(db.user.update).not.toHaveBeenCalled();
    expect(db.userSalon.update).not.toHaveBeenCalled();
  });

  it("allowed when the actor outranks the person at every branch", async () => {
    mockRefusal.mockResolvedValue(null);
    expect((await updateUser({ ...unchanged, email: "sara.k@example.com" })).success).toBe(true);
    expect(db.user.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ email: "sara.k@example.com" }) }));
  });
});

describe("switching your own bookings here", () => {
  beforeEach((): void => {
    mockCheckAuth.mockResolvedValue({ userId: "s1", role: "admin", roleId: "r_admin", salonId: "north", isSuperAdmin: false });
  });

  it("follows the same rule as the Branches section: refused unless you're an Owner here or the organization's owner", async () => {
    mockOwnBookings.mockResolvedValue(false);
    expect(await updateUser({ ...unchanged, isServiceProvider: false })).toEqual({
      success: false,
      error: "You can't change whether you take bookings. Ask the owner to change it for you.",
    });
    expect(mockOwnBookings).toHaveBeenCalledWith(expect.objectContaining({ userId: "s1" }), "north", { slug: "staff" });
    expect(db.userSalon.update).not.toHaveBeenCalled();
  });

  it("never switches your own account off, even sent straight to the save", async () => {
    mockOwnBookings.mockResolvedValue(true);
    expect(await updateUser({ ...unchanged, isActive: false })).toEqual({ success: false, error: "You cannot deactivate your own account" });
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it("allowed when that rule says yes (the organization's owner, here as Admin)", async () => {
    mockOwnBookings.mockResolvedValue(true);
    expect((await updateUser({ ...unchanged, isServiceProvider: false })).success).toBe(true);
    expect(db.userSalon.update).toHaveBeenCalledWith({ where: { userId_salonId: { userId: "s1", salonId: "north" } }, data: { isServiceProvider: false } });
  });

  it("a phone number someone else in the organization has is refused", async () => {
    mockRefusal.mockResolvedValue(null);
    mockSamePhone.mockResolvedValueOnce({ id: "james", firstName: "James", lastName: "Brown" });
    expect(await updateUser({ ...unchanged, phone: "0300 1234567" })).toEqual({ success: false, error: "This phone number already belongs to James Brown." });
    expect(mockLockPeople).toHaveBeenCalledWith(db, "north");
    expect(mockSamePhone).toHaveBeenCalledWith(["north"], "0300 1234567", "s1", db);
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it("a new phone number nobody else has is saved, after the same check", async () => {
    mockRefusal.mockResolvedValue(null);
    expect((await updateUser({ ...unchanged, phone: "0300 7654321" })).success).toBe(true);
    expect(mockSamePhone).toHaveBeenCalledWith(["north"], "0300 7654321", "s1", db);
    expect(db.user.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ phone: "0300 7654321" }) }));
  });
});

describe("the profile's editors save only what they changed", () => {
  it("a name change writes only the name (so a contact change saved at the same moment isn't undone)", async () => {
    mockRefusal.mockResolvedValue(null);
    db.user.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) => (where.id ? { ...sara, phone: "+1 555 0100" } : null));
    expect(await updateStaffDetails({ id: "s1", firstName: "Sarah", lastName: "Khan" })).toEqual({ success: true, data: { id: "s1" } });
    expect(db.user.update.mock.calls[0][0].data).toEqual({ firstName: "Sarah" }); // the unchanged last name, email and phone left alone
  });

  it("a save sent with the whole profile, unchanged, writes none of it back (another editor may have just changed it)", async () => {
    mockRefusal.mockResolvedValue(null);
    db.user.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) => (where.id ? { ...sara, phone: "+1 555 0100" } : null));
    const result = await updateUser({ id: "s1", firstName: "Sara", lastName: "Khan", email: "sara@example.com", phone: "+1 555 0100", isActive: true });
    expect(result).toEqual({ success: true, data: expect.anything() });
    expect(db.user.update.mock.calls[0][0].data).toEqual({}); // nothing on the account changed, so nothing is written over it
    expect(logAudit).not.toHaveBeenCalled(); // and nothing is logged as changed
  });

  it("logs what did change, switching the account off included", async () => {
    mockRefusal.mockResolvedValue(null);
    db.user.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) => (where.id ? sara : null));
    expect((await updateUser({ id: "s1", firstName: "Sara", lastName: "Khan", email: "sara@example.com", isActive: false })).success).toBe(true);
    expect(vi.mocked(logAudit).mock.calls[0][0]).toMatchObject({ action: "USER_UPDATED", details: { isActive: { from: "true", to: "false" } } });
  });

  it("checks the details sent like the full form does", async () => {
    expect(await updateStaffDetails({ id: "s1", email: "not-an-email" })).toEqual({ success: false, error: "Invalid email address" });
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it("ignores anything but the four details (a role or active flag can't slip in), and refuses an unknown person", async () => {
    mockRefusal.mockResolvedValue(null);
    await updateStaffDetails({ id: "s1", email: "new@example.com", ...({ role: "r_owner", isActive: false } as object) });
    expect(db.userSalon.update).not.toHaveBeenCalled();
    expect(db.user.update.mock.calls[0][0].data).not.toHaveProperty("isActive");
    db.user.findUnique.mockResolvedValue(null);
    expect(await updateStaffDetails({ id: "nobody", firstName: "X" })).toEqual({ success: false, error: "User not found" });
  });
});

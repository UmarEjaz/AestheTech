import { describe, it, expect, vi, beforeEach } from "vitest";

// One phone number per person in an organization, and nobody makes an every-branch change (like time off) for
// themselves, except the org owner, since nobody is above them.

const { db, mockAccountRefusal } = vi.hoisted(() => ({
  mockAccountRefusal: vi.fn(),
  db: { $queryRaw: vi.fn(), salon: { findUnique: vi.fn() }, userSalon: { findFirst: vi.fn() } },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/user-account-guard", () => ({ accountChangeRefusal: (...a: unknown[]) => mockAccountRefusal(...a) }));

import { everyBranchRefusal, lockOrgPeople, orgUserWithPhone, phoneKey, phoneTaken } from "./staff-identity";

const me = { userId: "me", salonId: "north", isSuperAdmin: false };

beforeEach((): void => {
  vi.clearAllMocks();
  db.salon.findUnique.mockResolvedValue({ id: "north", parentSalonId: "main" });
});

describe("phone numbers", () => {
  it("compares the last 10 digits however typed, and ignores ones too short to mean anything", () => {
    expect(phoneKey("+92 (300) 123-4567")).toBe("3001234567");
    expect(phoneKey("0300-1234567")).toBe("3001234567");
    expect(phoneKey("12-34")).toBeNull();
    expect(phoneKey(null)).toBeNull();
  });

  it("finds who in the organization has it, leaving out the person being edited", async () => {
    db.$queryRaw.mockResolvedValue([{ id: "james", firstName: "James", lastName: "Brown" }]);
    expect(await orgUserWithPhone(["main", "north"], "0300 1234567", "emma")).toEqual({ id: "james", firstName: "James", lastName: "Brown" });
    expect(db.$queryRaw.mock.calls[0]).toEqual(expect.arrayContaining(["emma", "3001234567"]));
    expect(phoneTaken({ firstName: "James", lastName: "Brown" })).toBe("This phone number already belongs to James Brown. Each person needs their own phone number.");
  });

  it("inside a save: takes the organization's lock, and checks with that save's connection", async () => {
    const tx = { $executeRaw: vi.fn(), $queryRaw: vi.fn().mockResolvedValue([]) };
    await lockOrgPeople(tx as never, "main");
    const [sql, key] = tx.$executeRaw.mock.calls[0] as [TemplateStringsArray, string];
    expect(sql.join("?")).toContain("pg_advisory_xact_lock(hashtext(?))");
    expect(key).toBe("main");
    expect(await orgUserWithPhone(["main"], "0300 1234567", undefined, tx as never)).toBeNull();
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it("asks nothing for no phone, or no branches", async () => {
    expect(await orgUserWithPhone(["main"], "")).toBeNull();
    expect(await orgUserWithPhone([], "0300 1234567")).toBeNull();
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });
});

describe("changes that count at every branch", () => {
  it("for someone else: you must be above them at every branch they work at", async () => {
    mockAccountRefusal.mockResolvedValue("Emma also works at Main, where you either don't have a role or your role isn't higher than Emma's.");
    expect(await everyBranchRefusal(me, { id: "emma", firstName: "Emma" })).toBe("Emma also works at Main, where you either don't have a role or your role isn't higher than Emma's.");
  });

  it("for yourself: only the org owner (Owner at the main salon), or a super admin", async () => {
    db.userSalon.findFirst.mockResolvedValue(null);
    expect(await everyBranchRefusal(me, { id: "me", firstName: "Me" })).toBe("This action can only be performed by someone with a higher-level role than yours.");
    expect(db.userSalon.findFirst.mock.calls[0][0].where).toMatchObject({ userId: "me", salonId: "main", roleDefinition: { isSystem: true, slug: "owner" } });
    db.userSalon.findFirst.mockResolvedValue({ id: "us1" });
    expect(await everyBranchRefusal(me, { id: "me", firstName: "Me" })).toBeNull();
    expect(await everyBranchRefusal({ ...me, isSuperAdmin: true }, { id: "me", firstName: "Me" })).toBeNull();
    expect(mockAccountRefusal).not.toHaveBeenCalled();
  });

  it("inside a save, reads everything through it (for someone else, and for yourself)", async () => {
    const tx = { salon: { findUnique: vi.fn(async () => ({ id: "north", parentSalonId: "main" })) }, userSalon: { findFirst: vi.fn(async () => ({ id: "us1" })) }, roleDefinition: { findMany: vi.fn() } };
    mockAccountRefusal.mockResolvedValue(null);
    await everyBranchRefusal(me, { id: "emma", firstName: "Emma" }, tx as never);
    expect(mockAccountRefusal).toHaveBeenCalledWith(me, { id: "emma", firstName: "Emma" }, tx);
    expect(await everyBranchRefusal(me, { id: "me", firstName: "Me" }, tx as never)).toBeNull();
    expect(tx.salon.findUnique).toHaveBeenCalled();
    expect(tx.userSalon.findFirst).toHaveBeenCalled();
    expect(db.salon.findUnique).not.toHaveBeenCalled();
    expect(db.userSalon.findFirst).not.toHaveBeenCalled();
  });
});

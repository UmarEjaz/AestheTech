import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";

// The super admin's database row is found or made on their first sign-in. A super admin is never one of
// a salon's people (prisma/constraints.sql refuses it), so promoting an existing account removes its
// salon memberships in the same step.

const saved = vi.hoisted(() => {
  const before = { email: process.env.SUPER_ADMIN_EMAIL, password: process.env.SUPER_ADMIN_PASSWORD };
  process.env.SUPER_ADMIN_EMAIL = "owner-of-platform@example.invalid";
  process.env.SUPER_ADMIN_PASSWORD = "test-only-password";
  return before;
});
afterAll((): void => {
  // Put the environment back so later test files see what they would have.
  for (const [key, value] of [["SUPER_ADMIN_EMAIL", saved.email], ["SUPER_ADMIN_PASSWORD", saved.password]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
vi.mock("server-only", () => ({}));
vi.mock("bcryptjs", () => ({ default: { hash: vi.fn(async () => "unreachable") } }));

import type { PrismaClient } from "@prisma/client";
import { findOrCreateSuperAdminUser } from "./super-admin";

const db = {
  user: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
  userSalon: { deleteMany: vi.fn() },
  $transaction: vi.fn(async (ops: unknown[]) => Promise.all(ops)),
};
const prisma = db as unknown as PrismaClient;
const row = { id: "u9", email: "owner-of-platform@example.invalid", firstName: "Pat", lastName: "Lee" };

beforeEach((): void => {
  vi.clearAllMocks();
});

describe("finding or making the super admin's row", () => {
  it("promotes an existing account, removing its salon memberships in the same step", async () => {
    db.user.findUnique.mockResolvedValue({ ...row, isSuperAdmin: false });
    expect(await findOrCreateSuperAdminUser(prisma)).toEqual(row);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.userSalon.deleteMany).toHaveBeenCalledWith({ where: { userId: "u9" } });
    expect(db.user.update).toHaveBeenCalledWith({ where: { id: "u9" }, data: { isSuperAdmin: true, salonId: null } });
    // Memberships go first: the database refuses to make a salon member a super admin.
    expect(db.userSalon.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(db.user.update.mock.invocationCallOrder[0]);
  });

  it("leaves an account that is already super admin alone", async () => {
    db.user.findUnique.mockResolvedValue({ ...row, isSuperAdmin: true });
    expect(await findOrCreateSuperAdminUser(prisma)).toEqual(row);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("makes the row, with no salon, when there is none", async () => {
    db.user.findUnique.mockResolvedValue(null);
    db.user.create.mockResolvedValue(row);
    expect(await findOrCreateSuperAdminUser(prisma)).toEqual(row);
    expect(db.user.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ isSuperAdmin: true, salonId: null }) }));
  });
});

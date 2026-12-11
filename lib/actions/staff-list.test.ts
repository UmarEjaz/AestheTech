import { describe, it, expect, vi, beforeEach } from "vitest";

// The staff list: the people at the branch you're using, with their role there (switch branch to see another).

const { db, mockCheckAuth } = vi.hoisted(() => ({
  mockCheckAuth: vi.fn(),
  db: { user: { findMany: vi.fn(), count: vi.fn() }, $queryRaw: vi.fn() },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: () => mockCheckAuth() }));

import { getUsers } from "./staff-list";

const user = (id: string, role: string): object => ({
  id, firstName: id, lastName: "Test", email: `${id}@example.test`, phone: null, isActive: true,
  createdAt: new Date("2026-11-01T00:00:00Z"), updatedAt: new Date("2026-11-01T00:00:00Z"),
  userSalons: [{ roleDefinition: { slug: role.toLowerCase(), name: role, color: "#111111" } }], _count: { sales: 2 },
});

beforeEach((): void => {
  vi.clearAllMocks();
  mockCheckAuth.mockResolvedValue({ userId: "sarah", roleId: "r_owner", salonId: "main", isSuperAdmin: false });
  db.user.findMany.mockResolvedValue([]);
  db.user.count.mockResolvedValue(0);
  db.$queryRaw.mockResolvedValue([]);
});

describe("the staff list", () => {
  it("lists only the branch you're using, never super admins, with each person's role and bookings there", async () => {
    db.user.findMany.mockResolvedValue([user("emma", "Staff"), user("nora", "Admin")]);
    db.user.count.mockResolvedValue(2);
    db.$queryRaw.mockResolvedValue([{ staffId: "emma", count: BigInt(3) }]);
    const result = await getUsers({ page: 1, limit: 15, role: "r_staff" });
    const where = db.user.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ isSuperAdmin: false, userSalons: { some: { salonId: "main", isActive: true, roleDefinitionId: "r_staff" } } });
    if (!result.success) throw new Error(result.error);
    expect(result.data.users.map((u) => [u.id, u.roleName, u._count.appointments, u._count.sales])).toEqual([["emma", "Staff", 3, 2], ["nora", "Admin", 0, 2]]);
    expect([result.data.total, result.data.totalPages]).toEqual([2, 1]);
  });

  it("refuses a bad request, and someone not allowed to see staff", async () => {
    expect(await getUsers({ page: 0 })).toEqual({ success: false, error: "Invalid request" });
    mockCheckAuth.mockResolvedValue(null);
    expect(await getUsers({})).toEqual({ success: false, error: "Unauthorized" });
  });
});

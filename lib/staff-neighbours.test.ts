import { describe, it, expect, vi, beforeEach } from "vitest";

const { db } = vi.hoisted(() => ({ db: { userSalon: { findFirst: vi.fn(), count: vi.fn() } } }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));

import { staffNeighbours } from "./staff-neighbours";

const JOINED = new Date("2026-11-07T10:00:00Z");
const person = (id: string, firstName: string): object => ({ user: { id, firstName, lastName: "Smith" } });

beforeEach((): void => {
  vi.clearAllMocks();
});

describe("staffNeighbours", () => {
  it("finds who comes before and after in the list's order (newest first, then id), and where they are", async () => {
    db.userSalon.findFirst
      .mockResolvedValueOnce({ user: { createdAt: JOINED } }) // them
      .mockResolvedValueOnce(person("liam", "Liam")) // before
      .mockResolvedValueOnce(person("zoe", "Zoe")); // after
    db.userSalon.count.mockResolvedValueOnce(2).mockResolvedValueOnce(8);
    expect(await staffNeighbours("main", "emma")).toEqual({
      previous: { id: "liam", name: "Liam Smith" },
      next: { id: "zoe", name: "Zoe Smith" },
      position: 3,
      total: 8,
    });
    const [, before, after] = db.userSalon.findFirst.mock.calls.map((c) => c[0]);
    expect(before.where.user.OR).toEqual([{ createdAt: { gt: JOINED } }, { createdAt: JOINED, id: { gt: "emma" } }]);
    expect(before.orderBy).toEqual([{ user: { createdAt: "asc" } }, { user: { id: "asc" } }]);
    expect(after.where.user.OR).toEqual([{ createdAt: { lt: JOINED } }, { createdAt: JOINED, id: { lt: "emma" } }]);
    expect(after.where).toMatchObject({ salonId: "main", isActive: true, user: { isSuperAdmin: false } });
  });

  it("has no neighbour past either end, and nothing for someone not on this branch's list", async () => {
    db.userSalon.findFirst.mockResolvedValueOnce({ user: { createdAt: JOINED } }).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    db.userSalon.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    expect(await staffNeighbours("main", "emma")).toEqual({ previous: null, next: null, position: 1, total: 1 });
    db.userSalon.findFirst.mockResolvedValueOnce(null);
    expect(await staffNeighbours("main", "stranger")).toBeNull();
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";
import { livePlace, withLivePlace } from "./live-session";

const findMany = vi.fn();
const salonNames = vi.fn();
const db = { userSalon: { findMany }, salon: { findMany: salonNames } } as unknown as Parameters<typeof livePlace>[0];
const place = (salonId: string, slug: string): object => ({ salonId, roleDefinitionId: `r_${slug}`, roleDefinition: { slug } });
const sara = { id: "sara", salonId: "south", isPlatformAdmin: false, impersonation: null };

beforeEach((): void => {
  vi.clearAllMocks();
  salonNames.mockResolvedValue([{ id: "south", name: "South", isActive: true }, { id: "north", name: "North", isActive: true }]);
});

describe("livePlace", () => {
  it("shows the role they have now at the branch they're using (a promotion or demotion shows without signing in again)", async () => {
    findMany.mockResolvedValue([place("north", "staff"), place("south", "admin")]);
    expect(await livePlace(db, sara)).toEqual({ salonId: "south", salonRole: "admin", salonRoleId: "r_admin", moved: null });
    // Only active places at active branches, for an active account, in the order signing in picks from
    expect(findMany.mock.calls[0][0]).toMatchObject({ where: { userId: "sara", isActive: true, salon: { isActive: true }, user: { isActive: true } }, orderBy: { createdAt: "asc" } });
  });

  it("moves someone removed from the branch they're using to the first one they still work at, naming both", async () => {
    findMany.mockResolvedValue([place("north", "staff")]);
    expect(await livePlace(db, sara)).toEqual({ salonId: "north", salonRole: "staff", salonRoleId: "r_staff", moved: { from: "South", to: "North", closed: false } });
  });

  it("says when the branch they were using closed (rather than that they were removed from it)", async () => {
    findMany.mockResolvedValue([place("north", "staff")]);
    salonNames.mockResolvedValue([{ id: "south", name: "South", isActive: false }, { id: "north", name: "North", isActive: true }]);
    expect((await livePlace(db, sara))?.moved).toEqual({ from: "South", to: "North", closed: true });
  });

  it("leaves no branch when they work nowhere now (or their account was switched off)", async () => {
    findMany.mockResolvedValue([]);
    expect(await livePlace(db, sara)).toEqual({ salonId: null, salonRole: null, salonRoleId: null, moved: null });
  });

  it("while acting as someone, shows that person's role now and never moves the session", async () => {
    findMany.mockResolvedValue([]);
    const acting = { id: "root", salonId: "south", isPlatformAdmin: true, impersonation: { mode: "AS_USER" as const, actingAsUserId: "sara" } };
    expect(await livePlace(db, acting)).toEqual({ salonId: "south", salonRole: null, salonRoleId: null, moved: null });
    expect(findMany.mock.calls[0][0].where.userId).toBe("sara");
  });

  it("keeps the session as it is for a super admin in a branch, or with no branch in use", async () => {
    expect(await livePlace(db, { id: "root", salonId: "south", isPlatformAdmin: true, impersonation: { mode: "PLATFORM", actingAsUserId: null } })).toBeNull();
    expect(await livePlace(db, { ...sara, salonId: null })).toBeNull();
    expect(await livePlace(db, { id: "root", salonId: "south", isPlatformAdmin: true, impersonation: null })).toBeNull();
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe("withLivePlace", () => {
  it("puts where they work now on the session", async () => {
    findMany.mockResolvedValue([place("south", "staff")]);
    const user = { salonId: "south", salonRole: "admin", salonRoleId: "r_admin" };
    await withLivePlace(db, user, sara);
    expect(user).toEqual({ salonId: "south", salonRole: "staff", salonRoleId: "r_staff", moved: null });
  });

  it("keeps the signed-in values if the database can't be read (the actions check again), and in middleware", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    findMany.mockRejectedValue(new Error("down"));
    const user = { salonId: "south", salonRole: "admin" };
    await withLivePlace(db, user, sara);
    expect(user).toEqual({ salonId: "south", salonRole: "admin" });
    vi.stubEnv("NEXT_RUNTIME", "edge");
    try {
      findMany.mockClear();
      await withLivePlace(db, user, sara);
      expect(findMany).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

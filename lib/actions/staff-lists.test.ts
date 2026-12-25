import { describe, it, expect, vi, beforeEach } from "vitest";

// A salon's staff, wherever it is listed or counted, means its active memberships, never a super admin
// (they run the platform; they aren't one of the salon's people, even if an old record lists them at a branch).

const { mockCheckAuth, calls, returns, db } = vi.hoisted(() => {
  const calls: Array<{ model: string; method: string; args: unknown }> = [];
  const returns: Record<string, unknown> = {}; // "model.method" → what that call returns, for one test
  const empty: Record<string, unknown> = { findMany: [], groupBy: [], count: 0, findFirst: null, findUnique: null, aggregate: { _sum: {} } };
  const model = (name: string): Record<string, unknown> =>
    new Proxy({} as Record<string, unknown>, {
      get: (fns, method: string) =>
        fns[method] ??
        (fns[method] = vi.fn(async (args: unknown) => (calls.push({ model: name, method, args }), returns[`${name}.${method}`] ?? empty[method] ?? null))),
    });
  const db: Record<string, unknown> = new Proxy({} as Record<string, unknown>, {
    get: (target, name: string) => {
      if (name === "$transaction") return async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(db);
      return target[name] ?? (target[name] = model(name));
    },
  });
  return { mockCheckAuth: vi.fn(), calls, returns, db };
});
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/auth-helpers", () => ({ checkAuth: () => mockCheckAuth(), checkAuthBasic: () => mockCheckAuth() }));
vi.mock("@/lib/permissions", () => ({ hasPermission: vi.fn(async () => true), canManageRole: vi.fn(async () => true) }));
vi.mock("@/lib/redis", () => ({ invalidateDashboardCache: vi.fn(), cacheGet: vi.fn(), cacheSet: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("./audit", () => ({ logAudit: vi.fn() }));
vi.mock("./settings", () => ({ getTimezone: vi.fn(async () => "UTC") }));
vi.mock("@/lib/user-account-guard", () => ({ accountChangeRefusal: vi.fn(async () => null), changesSharedDetails: vi.fn(() => true), isOrgOwnerOver: vi.fn(async () => false) }));
vi.mock("./modules", () => ({ isModuleEnabled: vi.fn(async () => true) }));

import { getBranches } from "./branch";
import { getBranchStaff } from "./salary-config";
import { previewPayrollRun, createPayrollRun, getPayrollSummary } from "./payroll";
import { assignStaffToBranch } from "./staff-transfer";
import { getActiveStaff, updateUser, changePassword, toggleUserActive, deleteUser } from "./user";
import { getRoleDefinitions } from "./role";
import { getStaffForAppointments } from "./appointment";
import { createSalaryConfig, updateSalaryConfig } from "./salary-config";

const NO_SUPER_ADMINS = { isSuperAdmin: false };
/** Every membership query the action made, wherever it sits (a direct query or a nested count). */
const membershipFilters = (): unknown[] => {
  const found: unknown[] = [];
  const walk = (v: unknown): void => {
    if (!v || typeof v !== "object") return;
    for (const [k, inner] of Object.entries(v)) {
      if (k === "userSalons" && inner && typeof inner === "object" && "where" in inner) found.push((inner as { where: unknown }).where);
      walk(inner);
    }
  };
  for (const c of calls) {
    if (c.model === "userSalon") found.push((c.args as { where?: unknown })?.where);
    walk(c.args);
  }
  return found;
};

beforeEach((): void => {
  vi.clearAllMocks();
  calls.length = 0;
  for (const key of Object.keys(returns)) delete returns[key];
  mockCheckAuth.mockResolvedValue({ userId: "u1", role: "owner", roleId: "r1", salonId: "north", isSuperAdmin: false });
  (db.salon as { findUnique: ReturnType<typeof vi.fn> }).findUnique.mockImplementation(async (args: unknown) => {
    calls.push({ model: "salon", method: "findUnique", args });
    return { id: "north", parentSalonId: null, name: "North", _count: { userSalons: 0 } };
  });
  (db.salon as { findMany: ReturnType<typeof vi.fn> }).findMany.mockImplementation(async (args: unknown) => {
    calls.push({ model: "salon", method: "findMany", args });
    return [{ id: "north", parentSalonId: null, name: "North", _count: { userSalons: 0 } }];
  });
});

describe("a salon's staff never includes super admins", () => {
  it.each([
    ["the branch list's staff counts", false, (): Promise<unknown> => getBranches()],
    ["the salary staff picker", true, (): Promise<unknown> => getBranchStaff()],
    ["a payroll preview", true, (): Promise<unknown> => previewPayrollRun({ periodStart: new Date("2026-10-01"), periodEnd: new Date("2026-10-31") })],
    ["a new payroll run", true, (): Promise<unknown> => createPayrollRun({ periodStart: new Date("2026-10-01"), periodEnd: new Date("2026-10-31") })],
    ["the payroll summary's staff count", true, (): Promise<unknown> => getPayrollSummary()],
    ["the booking and sale staff picker", true, (): Promise<unknown> => getStaffForAppointments()],
    ["the active staff list", true, (): Promise<unknown> => getActiveStaff()],
    ["adding someone to a branch", true, (): Promise<unknown> => ((returns["roleDefinition.findFirst"] = { id: "r_staff" }), (returns["user.findUnique"] = { id: "sa", salonId: "north" }), assignStaffToBranch("sa", "north", "r_staff"))],
    ["moving a salary config to someone else", true, (): Promise<unknown> => ((returns["salaryConfig.findFirst"] = { id: "c1", userId: "s1", salonId: "north" }), updateSalaryConfig("c1", { userId: "sa", payType: "MONTHLY", baseRate: 100, effectiveDate: new Date("2026-10-01") }))],
    ["the roles page's people counts", true, (): Promise<unknown> => ((returns["roleDefinition.findMany"] = [{ id: "r_staff", slug: "staff", name: "Staff", isSystem: true, hierarchyLevel: 50 }]), getRoleDefinitions())],
    ["editing someone's account", true, (): Promise<unknown> => (((returns["user.findUnique"] = { id: "sa", email: "sa@example.com", firstName: "S", lastName: "A", isActive: true, isSuperAdmin: true, salonId: "north" })), updateUser({ id: "sa", firstName: "S", lastName: "A", email: "sa@example.com", role: "r_staff" }))],
    ["resetting someone's password", true, (): Promise<unknown> => (((returns["user.findUnique"] = { id: "sa", email: "sa@example.com", firstName: "S", lastName: "A", isActive: true, isSuperAdmin: true, salonId: "north" })), changePassword({ userId: "sa", newPassword: "Passw0rdOK", confirmPassword: "Passw0rdOK" }))],
    ["switching someone's account off", true, (): Promise<unknown> => (((returns["user.findUnique"] = { id: "sa", email: "sa@example.com", firstName: "S", lastName: "A", isActive: true, isSuperAdmin: true, salonId: "north" })), toggleUserActive("sa"))],
    ["deleting someone's account", true, (): Promise<unknown> => (((returns["user.findUnique"] = { id: "sa", email: "sa@example.com", firstName: "S", lastName: "A", isActive: true, isSuperAdmin: true, salonId: "north" })), deleteUser("sa"))],
    ["a new salary config's staff check", true, (): Promise<unknown> => createSalaryConfig({ userId: "sa", payType: "MONTHLY", baseRate: 100, effectiveDate: new Date("2026-10-01") })],
  ])("%s", async (_name, listsStaff, run) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await run();
    // The action really ran its staff query (not just some nested count that happens to pass).
    if (listsStaff) expect(calls.some((c) => c.model === "userSalon")).toBe(true);
    const filters = membershipFilters();
    expect(filters.length).toBeGreaterThan(0);
    for (const where of filters) expect(where).toEqual(expect.objectContaining({ isActive: true, user: expect.objectContaining(NO_SUPER_ADMINS) }));
  });
});

describe("the payroll summary's staff count", () => {
  it("counts each active person once, even when they work at more than one branch, leaving out switched-off accounts", async () => {
    returns["userSalon.findMany"] = [{ userId: "emma" }];
    const result = (await getPayrollSummary("all")) as { success: boolean; data?: { totalStaff: number } };
    expect(result.data?.totalStaff).toBe(1);
    expect(calls.find((c) => c.model === "userSalon" && c.method === "findMany")?.args).toMatchObject({ distinct: ["userId"], where: { user: { isActive: true } } });
  });
});

describe("the booking staff picker's days off", () => {
  const day = new Date("2027-01-05T00:00:00Z");
  const emma = { user: { id: "emma", firstName: "Emma", lastName: "Wilson", timeOff: [{ startDate: day, endDate: day, reason: "Medical", createdBy: { firstName: "Sara", lastName: "Khan" } }] } };

  it("gives the days but not why to someone who can't see staff's time off, and why to someone who can", async () => {
    returns["userSalon.findMany"] = [emma];
    mockCheckAuth.mockResolvedValueOnce({ userId: "u1", role: "staff", roleId: "r1", salonId: "north", isSuperAdmin: false }).mockResolvedValueOnce(null); // may see appointments, not staff
    const hidden = (await getStaffForAppointments()) as { data: { daysOff: unknown[] }[] };
    expect(hidden.data[0].daysOff).toEqual([{ from: "2027-01-05", to: "2027-01-05", reason: null, addedBy: "Sara Khan" }]);
    const shown = (await getStaffForAppointments()) as { data: { daysOff: unknown[] }[] }; // both, by default
    expect(shown.data[0].daysOff).toEqual([{ from: "2027-01-05", to: "2027-01-05", reason: "Medical", addedBy: "Sara Khan" }]);
  });
});

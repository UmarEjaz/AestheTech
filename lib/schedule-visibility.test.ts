// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockPermission, mockModule, mockAuthorities } = vi.hoisted(() => ({
  mockPermission: vi.fn(),
  mockModule: vi.fn(),
  mockAuthorities: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/permissions", () => ({ hasPermission: (...a: unknown[]): unknown => mockPermission(...a) }));
vi.mock("@/lib/actions/modules", () => ({ isModuleEnabled: (...a: unknown[]): unknown => mockModule(...a) }));
vi.mock("@/lib/branch-authority", () => ({
  loadOrg: vi.fn(async () => ({ rootId: "main", branches: [{ id: "main" }, { id: "north" }, { id: "south" }, { id: "east" }] })),
  branchAuthorities: (...a: unknown[]): unknown => mockAuthorities(...a),
}));

import { schedulesVisibleAt, schedulesVisibleLater } from "./schedule-visibility";
import { loadOrg } from "@/lib/branch-authority";

const at = (salonId: string, roleId: string | null, orgOwner = false): [string, object] => [salonId, { salonId, roleId, orgOwner, superAdmin: false, manages: true }];

beforeEach((): void => {
  vi.clearAllMocks();
  // Ali: a manager at Main and North (allowed to see schedules only at Main), staff at East, nothing at South
  mockAuthorities.mockResolvedValue(new Map([at("main", "r_manager"), at("north", "r_front"), at("south", null), at("east", "r_manager")]));
  mockPermission.mockImplementation(async (roleId: string) => roleId === "r_manager");
  mockModule.mockImplementation(async (salonId: string) => salonId !== "east"); // Schedules switched off at East
});

describe("schedulesVisibleAt", () => {
  it("only where they may see schedules, with the Schedules module on there", async () => {
    const sees = await schedulesVisibleAt({ userId: "ali", salonId: "main", isSuperAdmin: false });
    expect(["main", "north", "south", "east", "elsewhere"].map(sees)).toEqual([true, false, false, false, false]);
    // asked branch by branch, with that branch's id (so a permission given to them only there counts there)
    expect(mockPermission).toHaveBeenCalledWith("r_manager", "schedules:view", false, "main", "ali");
    expect(mockPermission).toHaveBeenCalledWith("r_front", "schedules:view", false, "north", "ali");
  });

  it("an org owner sees them at every branch with the module on, without asking for permission", async () => {
    mockAuthorities.mockResolvedValue(new Map([at("main", "r_owner", true), at("north", "r_owner", true), at("east", "r_owner", true)]));
    const sees = await schedulesVisibleAt({ userId: "olivia", salonId: "north", isSuperAdmin: false });
    expect(["main", "north", "east"].map(sees)).toEqual([true, true, false]);
    expect(mockPermission).not.toHaveBeenCalled();
  });

  it("nowhere when the organization can't be found", async () => {
    vi.mocked(loadOrg).mockResolvedValueOnce(null);
    expect((await schedulesVisibleAt({ userId: "ali", salonId: "main", isSuperAdmin: false }))("main")).toBe(false);
  });

  it("the later version works it out only when first asked, and only once", async () => {
    const sees = schedulesVisibleLater({ userId: "ali", salonId: "main", isSuperAdmin: false });
    expect(mockAuthorities).not.toHaveBeenCalled(); // most saves never need it
    expect([await sees("main"), await sees("north")]).toEqual([true, false]);
    expect(mockAuthorities).toHaveBeenCalledTimes(1);
  });

  it("the later version counts a failed check as \"can't see\" everywhere, and says so in the log once", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    mockAuthorities.mockRejectedValueOnce(new Error("down"));
    const sees = schedulesVisibleLater({ userId: "ali", salonId: "main", isSuperAdmin: false });
    expect([await sees("main"), await sees("north")]).toEqual([false, false]);
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  it("a super admin in support mode sees them everywhere", async () => {
    expect((await schedulesVisibleAt({ userId: "root", salonId: "main", isSuperAdmin: true }))("south")).toBe(true);
    expect(mockAuthorities).not.toHaveBeenCalled();
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockModuleOn, mockHasPermission } = vi.hoisted(() => ({ mockModuleOn: vi.fn(), mockHasPermission: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/actions/modules", () => ({ isModuleEnabled: (...a: unknown[]): unknown => mockModuleOn(...a) }));
vi.mock("@/lib/permissions", () => ({ hasPermission: (...a: unknown[]): unknown => mockHasPermission(...a) }));

import { seesAppointmentsAt } from "./appointment-visibility";

beforeEach((): void => {
  vi.clearAllMocks();
  mockModuleOn.mockResolvedValue(true);
  mockHasPermission.mockResolvedValue(true);
});

describe("seesAppointmentsAt", () => {
  it("needs permission to see appointments at that branch, with Appointments switched on there", async () => {
    expect(await seesAppointmentsAt("north", "r_admin", false, "me")).toBe(true);
    expect(mockHasPermission).toHaveBeenCalledWith("r_admin", "appointments:view", false, "north", "me");
    mockHasPermission.mockResolvedValueOnce(false);
    expect(await seesAppointmentsAt("north", "r_admin", false, "me")).toBe(false);
    expect(await seesAppointmentsAt("north", null, false, "me")).toBe(false); // no role there
  });

  it("never with Appointments switched off there, even for the org owner", async () => {
    mockModuleOn.mockResolvedValue(false);
    expect(await seesAppointmentsAt("north", "r_admin", false, "me")).toBe(false);
    expect(await seesAppointmentsAt("north", null, false, "me", true)).toBe(false);
    expect(mockModuleOn).toHaveBeenCalledWith("north", "appointments");
  });

  it("the org owner has every permission; a super admin in support mode sees everything", async () => {
    expect(await seesAppointmentsAt("north", null, false, "me", true)).toBe(true);
    expect(mockHasPermission).not.toHaveBeenCalled();
    mockModuleOn.mockResolvedValue(false);
    expect(await seesAppointmentsAt("north", "", true, "me")).toBe(true);
  });
});

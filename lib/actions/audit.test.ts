import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const auditCreate = vi.fn();
const mockAuth = vi.fn();
vi.mock("@/lib/auth", () => ({ auth: () => mockAuth() }));
vi.mock("@/lib/prisma", () => ({ prisma: { auditLog: { create: (...a: unknown[]) => auditCreate(...a) } } }));
vi.mock("@/lib/permissions", () => ({ hasPermission: vi.fn() }));
vi.mock("./branch", () => ({ getOrganizationSalonIds: vi.fn() }));

import { logAudit } from "./audit";

// Every field but salonId, typed against the real params, so a missing salonId is the only possible error below.
const base: Omit<Parameters<typeof logAudit>[0], "salonId"> = {
  action: "CLIENT_CREATED",
  entityType: "Client",
  entityId: "c1",
  userId: "u1",
  userRole: "OWNER",
};

afterEach((): void => {
  vi.restoreAllMocks(); // undo the console.error silencing spy, even when a test fails early
});

beforeEach((): void => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue({ user: { id: "u1" } });
  auditCreate.mockResolvedValue({});
});

describe("logAudit", () => {
  it("records the salon the action happened in, so that salon's audit log shows it", async () => {
    await logAudit({ ...base, salonId: "salon_1" });
    expect(auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ salonId: "salon_1", action: "CLIENT_CREATED", isPlatformAction: false }),
    });
  });

  it("records no salon only when the caller says so (a platform-wide super admin action)", async () => {
    await logAudit({ ...base, action: "SALON_CREATED", userRole: "SUPER_ADMIN", salonId: null });
    expect(auditCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ salonId: null }) });
  });

  it("won't compile without a salon, so a new call can't silently drop out of the salon's log", () => {
    // Type-level guard, checked by `tsc`: if salonId ever becomes optional again, this directive is
    // unused and the type check fails. At run time the call is never made.
    const call = (): Promise<void> =>
      // @ts-expect-error salonId is required
      logAudit(base);
    expect(call).toBeTypeOf("function");
  });

  it("marks the row as a hidden platform action while a super admin is impersonating", async () => {
    mockAuth.mockResolvedValue({ user: { id: "sa1", impersonation: { mode: "AS_USER" } } });
    await logAudit({ ...base, salonId: "salon_1" });
    expect(auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ salonId: "salon_1", isPlatformAction: true, impersonatorId: "sa1" }),
    });
  });

  it("never throws when the write fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    auditCreate.mockRejectedValue(new Error("db down"));
    await expect(logAudit({ ...base, salonId: "salon_1" })).resolves.toBeUndefined();
  });
});

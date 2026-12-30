import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockAuth, mockSignOut, mockRedirect } = vi.hoisted(() => ({ mockAuth: vi.fn(), mockSignOut: vi.fn(), mockRedirect: vi.fn((_u: string): never => { throw new Error("NEXT_REDIRECT"); }) }));
vi.mock("@/lib/auth", () => ({ auth: () => mockAuth(), signOut: (o: unknown) => mockSignOut(o) }));
vi.mock("next/navigation", () => ({ redirect: (u: string) => mockRedirect(u) }));

import { GET } from "./route";

beforeEach((): void => {
  vi.clearAllMocks();
});

describe("signing out someone with no branch", () => {
  it("signs them out and says why on the sign-in page", async () => {
    mockAuth.mockResolvedValue({ user: { salonId: null, isPlatformAdmin: false } });
    await GET();
    expect(mockSignOut).toHaveBeenCalledWith({ redirectTo: "/login?reason=no-branch" });
  });

  it("never signs out someone who still has a branch (a link here can't log people out)", async () => {
    mockAuth.mockResolvedValue({ user: { salonId: "north", isPlatformAdmin: false } });
    await expect(GET()).rejects.toThrow("NEXT_REDIRECT");
    expect(mockRedirect).toHaveBeenCalledWith("/dashboard");
    expect(mockSignOut).not.toHaveBeenCalled();
  });
});

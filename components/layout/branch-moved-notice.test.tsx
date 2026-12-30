// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, waitFor } from "@testing-library/react";

const { mockUseSession, mockUpdate, mockToast, mockGetSession, mockRefresh } = vi.hoisted(() => ({
  mockUseSession: vi.fn(),
  mockUpdate: vi.fn(async (_d: unknown) => null),
  mockToast: vi.fn(),
  mockGetSession: vi.fn(async (): Promise<unknown> => ({ user: { moved: null } })),
  mockRefresh: vi.fn(),
}));
vi.mock("next-auth/react", () => ({ useSession: () => mockUseSession(), getSession: () => mockGetSession() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mockRefresh }) }));
vi.mock("sonner", () => ({ toast: { info: (...a: unknown[]) => mockToast(...a) } }));

import { BranchMovedNotice, keep, movedMessage } from "./branch-moved-notice";

const moved = { from: "South", to: "North", closed: false };
const session = (m: typeof moved | null, salonId: string | null = "north"): object => ({ data: { user: { salonId, moved: m, isPlatformAdmin: false } }, status: "authenticated", update: mockUpdate });

const realLocation = window.location;
afterEach((): void => {
  Object.defineProperty(window, "location", { configurable: true, value: realLocation });
});

beforeEach((): void => {
  vi.clearAllMocks();
  mockGetSession.mockResolvedValue({ user: { moved: null } });
});

describe("BranchMovedNotice", () => {
  it("tells them once where they've been moved, saves that branch in their sign-in, and redraws the page for it", async () => {
    mockUseSession.mockReturnValue(session(moved));
    const { rerender } = render(<BranchMovedNotice />);
    rerender(<BranchMovedNotice />);
    expect(mockToast).toHaveBeenCalledTimes(1);
    expect(mockToast.mock.calls[0][0]).toBe("You've been moved to North because you no longer work at South. You can continue working as usual at North.");
    expect(mockUpdate).toHaveBeenCalledWith({ salonId: "north" });
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled());
  });

  it("says so when the branch closed, rather than that they were removed", () => {
    expect(movedMessage({ ...moved, closed: true })).toBe("You've been moved to North because South is no longer open. You can continue working as usual at North.");
  });

  it("says nothing when they weren't moved", () => {
    mockUseSession.mockReturnValue(session(null));
    render(<BranchMovedNotice />);
    expect(mockToast).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("sends someone left with no branch to be signed out (also when they move between pages)", () => {
    const assign = vi.fn();
    Object.defineProperty(window, "location", { configurable: true, value: { ...window.location, assign } });
    mockUseSession.mockReturnValue(session(null, null));
    render(<BranchMovedNotice />);
    expect(assign).toHaveBeenCalledWith("/api/auth/no-branch");
  });

  it("saves the branch again if a session read in flight wrote the old one back, and gives up after a few tries", async () => {
    mockGetSession.mockResolvedValueOnce({ user: { moved, salonId: "north" } }).mockResolvedValueOnce({ user: { moved: null, salonId: "north" } });
    await keep("north", mockUpdate);
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    mockUpdate.mockClear();
    mockGetSession.mockResolvedValue({ user: { moved, salonId: "north" } });
    await keep("north", mockUpdate);
    expect(mockUpdate).toHaveBeenCalledTimes(3);
  });

  it("stops saving it once they've picked another branch themselves (the switcher's choice wins)", async () => {
    mockGetSession.mockResolvedValue({ user: { moved, salonId: "uptown" } });
    await keep("north", mockUpdate);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });
});

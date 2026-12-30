// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { render } from "@testing-library/react";

const { mockWarning, mockDismiss, mockRefresh } = vi.hoisted(() => ({ mockWarning: vi.fn(), mockDismiss: vi.fn(), mockRefresh: vi.fn() }));
vi.mock("sonner", () => ({ toast: { warning: mockWarning, dismiss: mockDismiss } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mockRefresh }) }));

import { StaffLoadWarning } from "./staff-load-warning";

describe("StaffLoadWarning", () => {
  it("says the staff list didn't load, offers Try again (loads the page again), and goes once it has", () => {
    const { unmount } = render(<StaffLoadWarning />);
    expect(mockWarning).toHaveBeenCalledWith(expect.stringContaining("Couldn't load the staff list"), expect.objectContaining({ id: "staff-load-failed" }));
    const preventDefault = vi.fn();
    mockWarning.mock.calls[0][1].action.onClick({ preventDefault });
    expect(mockRefresh).toHaveBeenCalled();
    expect(preventDefault).toHaveBeenCalled(); // kept open, in case the retry fails too
    unmount();
    expect(mockDismiss).toHaveBeenCalledWith("staff-load-failed");
  });
});

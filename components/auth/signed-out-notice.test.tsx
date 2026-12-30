// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const { params } = vi.hoisted(() => ({ params: { current: new URLSearchParams() } }));
vi.mock("next/navigation", () => ({ useSearchParams: () => params.current }));

import { SignedOutNotice } from "./signed-out-notice";

describe("SignedOutNotice", () => {
  it("says why they were signed out when they no longer work at any branch, and nothing otherwise", () => {
    params.current = new URLSearchParams("reason=no-branch");
    const { unmount } = render(<SignedOutNotice />);
    expect(screen.getByRole("status").textContent).toContain("you no longer work at any branch");
    unmount();
    params.current = new URLSearchParams();
    render(<SignedOutNotice />);
    expect(screen.queryByRole("status")).toBeNull();
  });
});

// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ShiftOverlapsBox } from "./shift-overlaps-box";

describe("ShiftOverlapsBox", () => {
  it("says how many shifts overlap, lists them, and says what to do", () => {
    render(<ShiftOverlapsBox found={{ clashes: ["Emma Wilson's Monday 09:00–10:00 shift here overlaps their Monday 09:00–10:00 shift at London."], more: 0 }} />);
    expect(screen.getByRole("region", { name: "Overlapping shifts" })).toBeTruthy();
    expect(screen.getByText("1 shift overlap with another branch")).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText(/change the shift here or at the other branch \(or ask whoever manages it\)/)).toBeTruthy();
  });

  it("counts those past the hundred listed, and says they'll show as these are fixed", () => {
    const clashes = Array.from({ length: 100 }, (_, i) => `Clash ${i}.`);
    render(<ShiftOverlapsBox found={{ clashes, more: 25 }} />);
    expect(screen.getByText("125 shift overlaps with another branch")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show all 100" }));
    expect(screen.getByText("…and 25 more. They'll show here as you fix these.")).toBeTruthy();
  });

  it("shows nothing when nothing overlaps, or when it couldn't be checked", () => {
    const { container, rerender } = render(<ShiftOverlapsBox found={{ clashes: [], more: 0 }} />);
    expect(container.innerHTML).toBe("");
    rerender(<ShiftOverlapsBox found={null} />);
    expect(container.innerHTML).toBe("");
  });
});

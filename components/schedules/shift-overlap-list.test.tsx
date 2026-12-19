// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ShiftOverlapList, OVERLAPS_SHOWN, overlapCount } from "./shift-overlap-list";

const clashes = Array.from({ length: 8 }, (_, i) => `Clash ${i + 1}.`);
const note = (more: number): string => `…and ${more} more.`;

describe("ShiftOverlapList", () => {
  it("shows the first few, all on Show all (scrolling in place, the button now Show fewer), and fewer again", () => {
    render(<ShiftOverlapList found={{ clashes, more: 0 }} moreNote={note} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(OVERLAPS_SHOWN);
    const toggle = screen.getByRole("button", { name: "Show all 8" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(screen.getAllByRole("listitem")).toHaveLength(8);
    expect(screen.getByRole("list", { name: "List of overlapping shifts" }).className).toContain("overflow-y-auto");
    expect(toggle.textContent).toBe("Show fewer");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(screen.getAllByRole("listitem")).toHaveLength(OVERLAPS_SHOWN);
  });

  it("counts those past the hundred described, saying so once opened", () => {
    render(<ShiftOverlapList found={{ clashes, more: 3 }} moreNote={note} />);
    expect(screen.queryByText("…and 3 more.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all 11" }));
    expect(screen.getByText("…and 3 more.")).toBeTruthy();
    expect(overlapCount({ clashes, more: 3 })).toBe(11);
  });

  it("starts short again for a later result, and offers no Show all when they all fit", () => {
    const { rerender } = render(<ShiftOverlapList found={{ clashes, more: 0 }} moreNote={note} />);
    fireEvent.click(screen.getByRole("button", { name: "Show all 8" }));
    rerender(<ShiftOverlapList found={{ clashes: [...clashes], more: 0 }} moreNote={note} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(OVERLAPS_SHOWN);
    rerender(<ShiftOverlapList found={{ clashes: clashes.slice(0, 2), more: 0 }} moreNote={note} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.queryByRole("button")).toBeNull();
  });
});

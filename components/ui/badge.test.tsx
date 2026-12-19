// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { Badge } from "./badge";

// A badge is a label, not a button. A hover colour from the default style used to survive a custom colour
// (e.g. "Takes bookings", light purple with dark purple text) and turned it dark purple on hover,
// so the text became unreadable.
describe("Badge", () => {
  it("has no hover colour, in any style, so a custom colour stays readable", () => {
    for (const variant of ["default", "secondary", "destructive", "outline", "success", "warning"] as const) {
      render(<Badge variant={variant}>{variant}</Badge>);
      expect(screen.getByText(variant).className).not.toMatch(/hover:/);
    }
    render(<Badge className="bg-purple-100 text-purple-800">Takes bookings</Badge>);
    expect(screen.getByText("Takes bookings").className).toMatch(/^(?!.*bg-primary).*bg-purple-100/);
  });
});

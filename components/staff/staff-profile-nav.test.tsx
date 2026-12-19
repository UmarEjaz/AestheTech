// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { BackToStaff, StaffStepper } from "./staff-profile-nav";

describe("StaffStepper", () => {
  it("links to the people either side, shows where this one is in the list, and goes back to the list", () => {
    const neighbours = { previous: { id: "liam", name: "Liam Smith" }, next: { id: "zoe", name: "Zoe Smith" }, position: 3, total: 1200 };
    render(
      <>
        <BackToStaff />
        <StaffStepper neighbours={neighbours} />
      </>
    );
    expect(screen.getByRole("link", { name: "All staff" }).getAttribute("href")).toBe("/dashboard/staff");
    expect(screen.getByRole("link", { name: "Previous staff member: Liam Smith" }).getAttribute("href")).toBe("/dashboard/staff/liam");
    const next = screen.getByRole("link", { name: "Next staff member: Zoe Smith" });
    expect(next.getAttribute("href")).toBe("/dashboard/staff/zoe");
    expect(next.getAttribute("title")).toBe("Next staff member: Zoe Smith");
    expect(screen.getByText("3 of 1,200")).toBeTruthy();
  });

  it("can't step past either end", () => {
    render(<StaffStepper neighbours={{ previous: null, next: null, position: 1, total: 1 }} />);
    expect(screen.getByRole("button", { name: "Previous staff member" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Next staff member" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("1 of 1")).toBeTruthy();
  });
});

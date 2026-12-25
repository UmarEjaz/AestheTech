// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { BranchPlaceFields } from "./branch-place-fields";

const base = { idPrefix: "b", branchName: "Downtown", roles: [{ id: "r_staff", name: "Staff" }], roleId: "r_staff", onRoleChange: vi.fn(), bookable: true, onBookableChange: vi.fn() };

describe("BranchPlaceFields", () => {
  it("shows a locked role read-only under its label, with a dash when there's no name", () => {
    const { rerender } = render(<BranchPlaceFields {...base} roleLocked lockedRoleName="Owner" />);
    expect(screen.queryByRole("combobox")).toBeNull();
    const role = screen.getByLabelText("Role at Downtown") as HTMLInputElement;
    expect(role.value).toBe("Owner");
    expect(role.readOnly).toBe(true);
    rerender(<BranchPlaceFields {...base} roleLocked />);
    expect((screen.getByLabelText("Role at Downtown") as HTMLInputElement).value).toBe("—");
  });

  it("offers the roles to pick from, and names the branch on each control", () => {
    render(<BranchPlaceFields {...base} />);
    expect(screen.getByLabelText("Role at Downtown").getAttribute("role")).toBe("combobox");
    expect(screen.getByLabelText("Role at Downtown").getAttribute("aria-required")).toBe("true"); // told it must be picked, before a failed save
    expect(screen.getByRole("switch", { name: "Takes bookings at Downtown" })).toBeTruthy();
  });

  it("can't be changed while a save is on its way", () => {
    render(<BranchPlaceFields {...base} disabled />);
    expect(screen.getByRole("combobox").hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("switch").hasAttribute("disabled")).toBe(true);
  });
});

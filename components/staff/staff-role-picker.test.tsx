// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const mockSave = vi.fn();
const mockToastSuccess = vi.fn();
const mockToastError = vi.fn();
vi.mock("@/lib/actions/staff-transfer", () => ({ saveStaffBranch: (...a: unknown[]) => mockSave(...a) }));
vi.mock("sonner", () => ({ toast: { success: (...a: unknown[]) => mockToastSuccess(...a), error: (...a: unknown[]) => mockToastError(...a) } }));

import { StaffRolePicker } from "./staff-role-picker";
import type { StaffBranchRow } from "@/lib/actions/staff-transfer";

const roles = [{ id: "r_admin", name: "Admin", slug: "admin" }, { id: "r_staff", name: "Staff", slug: "staff" }];
const here: StaffBranchRow = { salonId: "south", name: "South", isMain: false, isCurrent: true, membership: { roleId: "r_staff", roleName: "Staff", isServiceProvider: true }, canEdit: true, bookingOnly: false, roles };

beforeAll((): void => {
  // Radix Select needs these, which jsdom doesn't have
  Element.prototype.hasPointerCapture = (): boolean => false;
  Element.prototype.releasePointerCapture = (): void => {};
  Element.prototype.scrollIntoView = (): void => {};
});

beforeEach((): void => {
  vi.clearAllMocks();
  mockSave.mockResolvedValue({ success: true, data: { id: "x" } });
});

function pick(name: string): void {
  fireEvent.pointerDown(screen.getByRole("combobox", { name: "Role at South" }), { button: 0, ctrlKey: false, pointerType: "mouse" });
  fireEvent.click(screen.getByRole("option", { name }));
}

describe("StaffRolePicker", () => {
  it("changes their role at this branch, keeps their bookings as they were, and says so", async () => {
    render(<StaffRolePicker userId="sara" personName="Sara" row={here} color="#22C55E" />);
    pick("Admin");
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ userId: "sara", salonId: "south", roleId: "r_admin", editOnly: true })); // never brings back a place removed meanwhile
    expect(mockToastSuccess).toHaveBeenCalledWith("Sara is now Admin at South.");
  });

  it("shows why a change was refused", async () => {
    mockSave.mockResolvedValue({ success: false, error: "You can't give that role." });
    render(<StaffRolePicker userId="sara" personName="Sara" row={here} color="#22C55E" />);
    pick("Admin");
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("You can't give that role."));
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  it("is a plain label when you can't change their role (or it's your own)", () => {
    const { rerender } = render(<StaffRolePicker userId="sara" personName="Sara" row={{ ...here, canEdit: false }} color="#22C55E" />);
    expect(screen.getByText("Staff")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    rerender(<StaffRolePicker userId="me" personName="Me" row={{ ...here, bookingOnly: true }} color="#22C55E" />);
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("keeps a role you can't give listed as their current one", () => {
    render(<StaffRolePicker userId="sara" personName="Sara" row={{ ...here, membership: { roleId: "r_owner", roleName: "Owner", isServiceProvider: false } }} color="#22C55E" />);
    expect(screen.getByRole("combobox", { name: "Role at South" }).textContent).toContain("Owner");
  });
});

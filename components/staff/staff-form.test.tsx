// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, beforeAll } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";

const mockCreate = vi.fn();
const mockPush = vi.fn();
vi.mock("@/lib/actions/user", () => ({ createUser: (...a: unknown[]) => mockCreate(...a), updateUser: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush, back: vi.fn() }) }));
const mockToastError = vi.fn();
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: (...a: unknown[]) => mockToastError(...a) } }));
const mockFind = vi.fn(async (..._a: unknown[]): Promise<object> => ({ success: true, data: null }));
vi.mock("@/lib/actions/staff-transfer", () => ({ findExistingStaff: (...a: unknown[]) => mockFind(...a), assignStaffToBranch: vi.fn() }));

import { StaffForm } from "./staff-form";
import { RolesProvider, type RoleInfo } from "@/lib/roles-context";
import type { StaffBranchRow } from "@/lib/actions/staff-transfer";

const roles: RoleInfo[] = [
  { id: "r_owner", name: "Owner", slug: "owner", color: "#000", hierarchyLevel: 100, isSystem: true },
  { id: "r_staff", name: "Staff", slug: "staff", color: "#000", hierarchyLevel: 50, isSystem: false },
];
const north: StaffBranchRow = {
  salonId: "north", name: "North", isMain: false, isCurrent: false, membership: null, canEdit: true, bookingOnly: false,
  roles: [{ id: "r_north_staff", name: "Staff", slug: "staff" }],
};

beforeAll((): void => {
  // Radix Select needs these, which jsdom doesn't have
  Element.prototype.hasPointerCapture = (): boolean => false;
  Element.prototype.releasePointerCapture = (): void => {};
  Element.prototype.scrollIntoView = (): void => {};
});

function pick(box: HTMLElement, name: string): void {
  fireEvent.pointerDown(box, { button: 0, ctrlKey: false, pointerType: "mouse" });
  fireEvent.click(screen.getByRole("option", { name }));
}

beforeEach((): void => {
  vi.clearAllMocks();
  mockCreate.mockResolvedValue({ success: true, data: { id: "ali" } });
});

describe("StaffForm (Add staff)", () => {
  it("sends the other branches ticked, each with its own role and bookings", async () => {
    render(
      <RolesProvider roles={roles}>
        <StaffForm currentUserRole="owner" otherBranches={[north]} />
      </RolesProvider>
    );
    fireEvent.change(screen.getByLabelText("First Name *"), { target: { value: "Ali" } });
    fireEvent.change(screen.getByLabelText("Last Name *"), { target: { value: "Raza" } });
    fireEvent.change(screen.getByLabelText("Email *"), { target: { value: "ali@example.com" } });
    fireEvent.change(screen.getByLabelText("Password *"), { target: { value: "Passw0rdOK" } });
    fireEvent.change(screen.getByLabelText("Confirm Password *"), { target: { value: "Passw0rdOK" } });
    const northCard = screen.getByText("North").closest("div.rounded-lg") as HTMLElement;
    fireEvent.click(within(northCard).getByRole("checkbox"));
    fireEvent.click(within(northCard).getByRole("switch")); // no bookings at North
    fireEvent.click(screen.getByRole("button", { name: "Create Staff Member" })); // no role here or at North: refused, both said at once
    expect(await screen.findAllByText("Pick a role.")).toHaveLength(2);
    expect(within(northCard).getByText("Pick a role.")).toBeTruthy();
    expect(mockCreate).not.toHaveBeenCalled();
    pick(screen.getByRole("combobox", { name: "Role *" }), "Staff");
    await waitFor(() => expect(screen.getAllByText("Pick a role.")).toHaveLength(1)); // only North's is left
    fireEvent.click(screen.getByRole("button", { name: "Create Staff Member" })); // still none at North: refused, and moved there
    await waitFor(() => expect(document.activeElement).toBe(within(northCard).getByRole("combobox")));
    expect(mockCreate).not.toHaveBeenCalled();
    pick(within(northCard).getByRole("combobox"), "Staff");
    fireEvent.click(screen.getByRole("button", { name: "Create Staff Member" }));
    await waitFor(() => expect(mockCreate).toHaveBeenCalled());
    expect(mockCreate.mock.calls[0][0]).toMatchObject({
      firstName: "Ali",
      role: "r_staff",
      otherBranches: [{ salonId: "north", roleId: "r_north_staff", isServiceProvider: false }],
    });
    expect(mockPush).toHaveBeenCalledWith("/dashboard/staff/ali");
  });

  it("an email or phone already used by someone in the organization: only adding them to this branch is offered, all in one box", async () => {
    mockFind.mockResolvedValue({ success: true, data: { id: "james", name: "James Brown", firstName: "James", matchedBy: "email", worksHere: false, canAddElsewhere: true, isActive: true, here: { id: "main", name: "Main" } } });
    render(
      <RolesProvider roles={roles}>
        <StaffForm currentUserRole="owner" otherBranches={[north]} />
      </RolesProvider>
    );
    fireEvent.change(screen.getByLabelText("Email *"), { target: { value: "james@aesthetech.com" } });
    expect(await screen.findByRole("heading", { name: "Add James to Main" }, { timeout: 3000 })).toBeTruthy();
    // Read out from a status area that was already on the page (one that appears filled in often isn't)
    expect(screen.getByRole("status").textContent).toBe("This email belongs to James Brown, who already works at another branch. To add James to Main, pick a role and click Add.");
    // Nothing for a new account, and no other branches: those are added from their profile afterwards
    for (const gone of ["First Name *", "Password *", "Role *"]) expect(screen.queryByLabelText(gone)).toBeNull();
    expect(screen.queryByText("Other Branches")).toBeNull();
    // Only the detail that found them shows: a phone typed here wouldn't be saved to their account
    expect(screen.getByLabelText("Phone").closest("div")?.className).toContain("hidden");
    expect(screen.getByLabelText("Email *").closest("div")?.className).not.toContain("hidden");
    expect(screen.queryByRole("button", { name: "Create Staff Member" })).toBeNull();
    expect(screen.getByText(/To add James to more branches/)).toBeTruthy(); // the server says there's another branch you could add James to
    expect(screen.queryByText("Pick a role.")).toBeNull(); // none picked for you, and nothing said until Add is pressed
    pick(screen.getByRole("combobox", { name: "Role at Main" }), "Staff");
    // Someone already here: nothing to add, but still a way back
    mockFind.mockResolvedValue({ success: true, data: { id: "james", name: "James Brown", firstName: "James", matchedBy: "email", worksHere: true, canAddElsewhere: false, isActive: true, here: { id: "main", name: "Main" } } });
    fireEvent.change(screen.getByLabelText("Email *"), { target: { value: "james.b@aesthetech.com" } });
    expect(await screen.findByRole("link", { name: "Open James's profile" }, { timeout: 3000 })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    mockFind.mockResolvedValue({ success: true, data: null }); // a new email: the new-account form comes back
    fireEvent.change(screen.getByLabelText("Email *"), { target: { value: "someone.new@example.com" } });
    expect(await screen.findByRole("button", { name: "Create Staff Member" }, { timeout: 3000 })).toBeTruthy();
    expect(screen.getByText("Other Branches")).toBeTruthy();
  });
}, 30000); // many Radix pickers and form steps: slow when every test file runs at once

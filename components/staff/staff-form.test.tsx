// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";

const mockCreate = vi.fn();
const mockPush = vi.fn();
vi.mock("@/lib/actions/user", () => ({ createUser: (...a: unknown[]) => mockCreate(...a), updateUser: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush, back: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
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
    fireEvent.click(screen.getByRole("button", { name: "Create Staff Member" }));
    await waitFor(() => expect(mockCreate).toHaveBeenCalled());
    expect(mockCreate.mock.calls[0][0]).toMatchObject({
      firstName: "Ali",
      role: "r_staff",
      otherBranches: [{ salonId: "north", roleId: "r_north_staff", isServiceProvider: false }],
    });
    expect(mockPush).toHaveBeenCalledWith("/dashboard/staff/ali");
  });

  it("an email or phone already used by someone in the organization: shows who, and won't make a second account", async () => {
    mockFind.mockResolvedValue({ success: true, data: { id: "james", name: "James Brown", firstName: "James", matchedBy: "email", branches: ["Downtown"], branchIds: ["downtown"], worksHere: false, isActive: true, here: { id: "main", name: "Main" } } });
    render(
      <RolesProvider roles={roles}>
        <StaffForm currentUserRole="owner" />
      </RolesProvider>
    );
    fireEvent.change(screen.getByLabelText("Email *"), { target: { value: "james@aesthetech.com" } });
    expect(await screen.findByText(/This email belongs to/, undefined, { timeout: 3000 })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Add James to Main as Staff");
    expect((screen.getByRole("button", { name: "Create Staff Member" }) as HTMLButtonElement).disabled).toBe(true);
    mockFind.mockResolvedValue({ success: true, data: { id: "james", name: "James Brown", firstName: "James", matchedBy: "phone", branches: ["Downtown"], branchIds: ["downtown"], worksHere: false, isActive: true, here: { id: "main", name: "Main" } } });
    fireEvent.change(screen.getByLabelText("Email *"), { target: { value: "someone.new@example.com" } });
    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "0300 1234567" } });
    expect(await screen.findByText(/This phone number belongs to/, undefined, { timeout: 3000 })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Create Staff Member" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

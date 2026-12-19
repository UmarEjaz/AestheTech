// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const mockPush = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush, refresh: vi.fn() }) }));
const mockToggle = vi.fn();
const mockRefusal = vi.fn(async (..._a: unknown[]) => ({ success: true, data: null as string | null }));
const mockDelete = vi.fn();
vi.mock("@/lib/actions/user", () => ({ deleteUser: (...a: unknown[]) => mockDelete(...a), toggleUserActive: (...a: unknown[]) => mockToggle(...a), getEveryBranchRefusal: (...a: unknown[]) => mockRefusal(...a) }));
vi.mock("@/lib/actions/staff-transfer", () => ({
  getStaffBranches: vi.fn(async () => ({ success: true, data: [{ salonId: "main", name: "Main", isMain: true, isCurrent: true, membership: { roleId: "r", roleName: "Staff", isServiceProvider: true }, canEdit: true, bookingOnly: false, roles: [] }] })),
}));
vi.mock("@/lib/actions/staff-bookings", () => ({
  reassignBooking: vi.fn(),
  getUpcomingBookings: vi.fn(async () => ({ success: true, data: { total: 1, hasMore: false, reassignTo: null, timezone: "UTC", items: [{ id: "a1", startTime: "2027-01-05T10:00:00.000Z", clientName: "Maria Garcia", services: ["Haircut"], busyIds: [], offIds: [] }] } })),
}));
vi.mock("@/lib/roles-context", () => ({ useRoles: () => [] }));
const mockToast = vi.fn();
const mockToastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { success: (...a: unknown[]) => mockToast(...a), error: (...a: unknown[]) => mockToastError(...a) } }));

import { StaffTable } from "./staff-table";
import type { UserListItem } from "@/lib/actions/staff-list";

const person = (id: string, firstName: string): UserListItem => ({
  id, firstName, lastName: "Test", email: `${id}@example.test`, phone: null, role: "staff", roleName: "Staff", roleColor: "#7c3aed",
  isActive: true, createdAt: new Date("2026-11-07T10:00:00Z"), updatedAt: new Date("2026-11-07T10:00:00Z"), orgOwnerOver: false, _count: { appointments: 0, sales: 0 },
});

describe("the staff list", () => {
  it("marks only the signed-in person with You, and opens a profile on a row click", () => {
    render(
      <StaffTable initialUsers={[person("emma", "Emma"), person("sarah", "Sarah")]} initialTotal={2} initialPage={1} initialTotalPages={1}
        currentUserId="sarah" timezone="UTC" fetchUsers={vi.fn()} />
    );
    expect(screen.getAllByText("You")).toHaveLength(1);
    expect(screen.getByText(/Sarah Test/).closest("tr")?.textContent).toContain("You");
    fireEvent.click(screen.getByText(/Emma Test/));
    expect(mockPush).toHaveBeenCalledWith("/dashboard/staff/emma");
  });

  it("deactivating from the list shows the same box as the profile, with their bookings, and says whose", async () => {
    mockToggle.mockResolvedValue({ success: true, data: { isActive: false } });
    render(
      <StaffTable initialUsers={[person("emma", "Emma"), person("sarah", "Sarah")]} initialTotal={2} initialPage={1} initialTotalPages={1}
        canEdit currentUserId="sarah" currentUserRole="owner" timezone="UTC" fetchUsers={vi.fn(async () => ({ success: true }))} />
    );
    fireEvent.click(screen.getAllByTitle("Deactivate")[0]);
    expect(await screen.findByText("Deactivate Emma Test?")).toBeTruthy();
    expect(await screen.findByText("Maria Garcia · Haircut")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Deactivate" }));
    await waitFor(() => expect(mockToggle).toHaveBeenCalledWith("emma", false));
    expect(mockToast).toHaveBeenCalledWith("Emma Test is now inactive and can no longer sign in.");
  });

  it("lets the organization's owner act on a branch's Owner (not a co-owner), as the server allows", () => {
    const branchOwner = { ...person("omar", "Omar"), role: "owner", roleName: "Owner" };
    const { unmount } = render(
      <StaffTable initialUsers={[{ ...branchOwner, orgOwnerOver: true }]} initialTotal={1} initialPage={1} initialTotalPages={1}
        canEdit currentUserId="sarah" currentUserRole="admin" timezone="UTC" fetchUsers={vi.fn()} />
    );
    expect((screen.getByTitle("Deactivate") as HTMLButtonElement).disabled).toBe(false);
    unmount();
    render(
      <StaffTable initialUsers={[branchOwner]} initialTotal={1} initialPage={1} initialTotalPages={1}
        canEdit currentUserId="sarah" currentUserRole="admin" timezone="UTC" fetchUsers={vi.fn()} />
    );
    expect((screen.getByTitle("Deactivate") as HTMLButtonElement).disabled).toBe(true); // outranked, and not the org owner
  });

  it("activating asks with their name, then does it", async () => {
    mockToggle.mockResolvedValue({ success: true, data: { isActive: true } });
    render(
      <StaffTable initialUsers={[{ ...person("emma", "Emma"), isActive: false }]} initialTotal={1} initialPage={1} initialTotalPages={1}
        canEdit currentUserId="sarah" currentUserRole="owner" timezone="UTC" fetchUsers={vi.fn(async () => ({ success: true }))} />
    );
    fireEvent.click(screen.getByTitle("Activate"));
    expect(await screen.findByText("Activate Emma Test?")).toBeTruthy();
    expect(screen.getByText("Emma will be able to sign in again.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Activate" }));
    await waitFor(() => expect(mockToggle).toHaveBeenCalledWith("emma", true));
  });

  it("searches as you type (after a pause), reloads straight away when the search is cleared, and pages", async () => {
    const page2 = { success: true, data: { users: [person("lisa", "Lisa")], total: 16, page: 2, totalPages: 2 } };
    const fetchUsers = vi.fn(async () => page2);
    render(
      <StaffTable initialUsers={[person("emma", "Emma")]} initialTotal={16} initialPage={1} initialTotalPages={2}
        currentUserId="sarah" timezone="UTC" fetchUsers={fetchUsers} />
    );
    fireEvent.change(screen.getByPlaceholderText(/Search by name/), { target: { value: "lis" } });
    await waitFor(() => expect(fetchUsers).toHaveBeenCalledWith({ query: "lis", role: undefined, isActive: undefined, page: 1, limit: 15 }));
    expect(await screen.findByText(/Lisa Test/)).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText(/Search by name/), { target: { value: "" } });
    expect(fetchUsers).toHaveBeenLastCalledWith({ query: undefined, role: undefined, isActive: undefined, page: 1, limit: 15 });
    // On page 2 (the reply above), Previous asks for page 1 once more and shows it
    const previous = screen.getByRole("button", { name: /Previous/ });
    await waitFor(() => expect((previous as HTMLButtonElement).disabled).toBe(false));
    const before = fetchUsers.mock.calls.length;
    fetchUsers.mockResolvedValueOnce({ success: true, data: { users: [person("emma", "Emma")], total: 16, page: 1, totalPages: 2 } });
    fireEvent.click(previous);
    await waitFor(() => expect(fetchUsers).toHaveBeenCalledTimes(before + 1));
    expect(fetchUsers).toHaveBeenLastCalledWith({ query: undefined, role: undefined, isActive: undefined, page: 1, limit: 15 });
    expect(await screen.findByText(/Emma Test/)).toBeTruthy();
    expect(screen.getAllByText(/Page 1 of 2/).length).toBeGreaterThan(0);
  });

  it("deletes someone after asking, then reloads the list", async () => {
    mockDelete.mockResolvedValue({ success: true });
    const fetchUsers = vi.fn(async () => ({ success: true, data: { users: [person("sarah", "Sarah")], total: 1, page: 1, totalPages: 1 } }));
    render(
      <StaffTable initialUsers={[person("emma", "Emma"), person("sarah", "Sarah")]} initialTotal={2} initialPage={1} initialTotalPages={1}
        canDelete currentUserId="sarah" currentUserRole="owner" timezone="UTC" fetchUsers={fetchUsers} />
    );
    fireEvent.click(screen.getAllByTitle("Delete staff")[0]);
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith("emma"));
    expect(mockToast).toHaveBeenCalledWith("User deleted successfully");
    await waitFor(() => expect(screen.queryByText(/Emma Test/)).toBeNull());
  });

  it("says so, and keeps them listed, when the connection drops while deleting", async () => {
    mockDelete.mockRejectedValue(new TypeError("Failed to fetch"));
    render(
      <StaffTable initialUsers={[person("emma", "Emma")]} initialTotal={1} initialPage={1} initialTotalPages={1}
        canDelete currentUserId="sarah" currentUserRole="owner" timezone="UTC" fetchUsers={vi.fn()} />
    );
    fireEvent.click(screen.getByTitle("Delete staff"));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("Couldn't reach the server. Check the connection and try again."));
    expect(screen.getByText(/Emma Test/)).toBeTruthy();
  });
});

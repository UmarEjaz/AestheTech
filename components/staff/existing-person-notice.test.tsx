// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, renderHook } from "@testing-library/react";
import type { ExistingPerson } from "@/lib/actions/staff-transfer";

const { mockFind, mockAssign, mockPush, mockToast } = vi.hoisted(() => ({ mockFind: vi.fn(), mockAssign: vi.fn(), mockPush: vi.fn(), mockToast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
vi.mock("sonner", () => ({ toast: mockToast }));
vi.mock("@/lib/actions/staff-transfer", () => ({ findExistingStaff: (...a: unknown[]) => mockFind(...a), assignStaffToBranch: (...a: unknown[]) => mockAssign(...a) }));

import { ExistingPersonNotice, useExistingPerson } from "./existing-person-notice";

const james = (more: Partial<ExistingPerson> = {}): ExistingPerson => ({
  id: "james", name: "James Brown", firstName: "James", matchedBy: "phone", branches: ["Downtown"], branchIds: ["downtown"], worksHere: false, isActive: true, here: { id: "main", name: "Main" }, ...more,
});
const props = { roleId: "r_staff", roleName: "Staff", isServiceProvider: true, otherBranches: [] };

beforeEach((): void => {
  vi.clearAllMocks();
  mockAssign.mockResolvedValue({ success: true, data: { id: "us1" } });
});

describe("someone already in the organization, on Add Staff", () => {
  it("offers to add them here with the role picked, instead of a second account, then opens their profile", async () => {
    render(<ExistingPersonNotice person={james()} {...props} otherBranches={[{ salonId: "north", roleId: "r_admin", isServiceProvider: false }]} />);
    expect(screen.getByRole("status").textContent).toContain("This phone number belongs to James Brown (works at Downtown), who already has an account. Add James to Main as Staff");
    fireEvent.click(screen.getByRole("button", { name: "Add James to Main" }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/dashboard/staff/james"));
    expect(mockAssign.mock.calls).toEqual([["james", "main", "r_staff", true], ["james", "north", "r_admin", false]]);
    expect(mockToast.success).toHaveBeenCalledWith("James Brown now works at Main too. No new account was made.");
  });

  it("skips a ticked branch they already work at, and still adds the rest", async () => {
    mockAssign.mockResolvedValue({ success: true, data: { id: "m" } });
    const otherBranches = [{ salonId: "downtown", roleId: "r_staff", isServiceProvider: true }, { salonId: "north", roleId: "r_admin", isServiceProvider: false }];
    render(<ExistingPersonNotice person={james()} {...props} otherBranches={otherBranches} />);
    fireEvent.click(screen.getByRole("button", { name: "Add James to Main" }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/dashboard/staff/james"));
    expect(mockAssign.mock.calls).toEqual([["james", "main", "r_staff", true], ["james", "north", "r_admin", false]]);
  });

  it("added here but refused at a second ticked branch: says why, and still opens their profile", async () => {
    mockAssign.mockResolvedValueOnce({ success: true, data: { id: "m" } }).mockResolvedValueOnce({ success: false, error: "You can only give someone a role lower than yours at North." });
    render(<ExistingPersonNotice person={james()} {...props} otherBranches={[{ salonId: "north", roleId: "r_admin", isServiceProvider: false }]} />);
    fireEvent.click(screen.getByRole("button", { name: "Add James to Main" }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/dashboard/staff/james"));
    expect(mockToast.error).toHaveBeenCalledWith("You can only give someone a role lower than yours at North.");
  });

  it("stays on the form when adding here is refused", async () => {
    mockAssign.mockResolvedValue({ success: false, error: "Cannot assign a role above your level" });
    render(<ExistingPersonNotice person={james()} {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Add James to Main" }));
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("Cannot assign a role above your level"));
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("an email or a phone match both mean they already have an account: nothing to wave off", () => {
    const { rerender } = render(<ExistingPersonNotice person={james()} {...props} />);
    expect(screen.queryByRole("button", { name: /different person/ })).toBeNull();
    rerender(<ExistingPersonNotice person={james({ matchedBy: "email" })} {...props} />);
    expect(screen.getByRole("status").textContent).toContain("This email belongs to James Brown");
  });

  it("an inactive account elsewhere: says to make it active first, and offers no Add", () => {
    render(<ExistingPersonNotice person={james({ isActive: false })} {...props} />);
    expect(screen.getByRole("status").textContent).toContain("James's account is inactive: someone who manages James at every branch must make it active again");
    expect(screen.queryByRole("button", { name: "Add James to Main" })).toBeNull();
  });

  it("someone already working here: says so, and links to their profile", () => {
    render(<ExistingPersonNotice person={james({ worksHere: true, isActive: false })} {...props} />);
    expect(screen.getByRole("status").textContent).toContain("James's account is inactive. James already works at");
    expect(screen.getByRole("link", { name: "Open James's profile" }).getAttribute("href")).toBe("/dashboard/staff/james");
  });

  it("asks once typing stops, only with a real-looking email", async () => {
    mockFind.mockResolvedValue({ success: true, data: james() });
    const { result, rerender } = renderHook(({ email, phone }) => useExistingPerson(email, phone), { initialProps: { email: "jam", phone: "" } });
    rerender({ email: "james@", phone: "0300 1234567" });
    await waitFor(() => expect(result.current?.id).toBe("james"));
    expect(mockFind).toHaveBeenCalledTimes(1);
    expect(mockFind).toHaveBeenCalledWith({ email: "james@", phone: "0300 1234567" });
  });
});

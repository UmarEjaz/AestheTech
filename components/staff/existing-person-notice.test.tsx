// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, renderHook } from "@testing-library/react";
import type { ExistingPerson } from "@/lib/actions/staff-transfer";

const { mockFind, mockAssign, mockPush, mockToast } = vi.hoisted(() => ({ mockFind: vi.fn(), mockAssign: vi.fn(), mockPush: vi.fn(), mockToast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
vi.mock("sonner", () => ({ toast: mockToast }));
vi.mock("@/lib/actions/staff-transfer", () => ({ findExistingStaff: (...a: unknown[]) => mockFind(...a), assignStaffToBranch: (...a: unknown[]) => mockAssign(...a) }));

import { ExistingPersonMessage, ExistingPersonNotice, useExistingPerson } from "./existing-person-notice";

const james = (more: Partial<ExistingPerson> = {}): ExistingPerson => ({
  id: "james", name: "James Brown", firstName: "James", matchedBy: "phone", worksHere: false, canAddElsewhere: true, isActive: true, here: { id: "main", name: "Main" }, ...more,
});
const roles = [{ id: "r_admin", name: "Admin" }, { id: "r_staff", name: "Staff" }];
const props = { roles, roleId: "r_staff", onRoleChange: vi.fn(), isServiceProvider: true, onBookableChange: vi.fn() };

beforeEach((): void => {
  vi.clearAllMocks();
  mockAssign.mockResolvedValue({ success: true, data: { id: "us1" } });
});

describe("someone already in the organization, on Add Staff", () => {
  it("adds them to this branch only, with the role and bookings picked in the box, then opens their profile", async () => {
    render(<><ExistingPersonMessage person={james()} /><ExistingPersonNotice person={james()} {...props} /></>);
    expect(document.body.textContent).toContain("This phone number belongs to James Brown, who already works at another branch.To add James to Main, pick a role and click Add.");
    expect(screen.getByRole("heading", { name: "Add James to Main" })).toBeTruthy();
    expect(screen.getByText("James keeps the same account and password.")).toBeTruthy(); // under the Add box's title
    expect(screen.getByText("To add James to more branches, use Branches on James's profile afterwards.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add James to Main" }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/dashboard/staff/james"));
    expect(mockAssign.mock.calls).toEqual([["james", "main", "r_staff", true]]);
    expect(mockToast.success).toHaveBeenCalledWith("James Brown now works at Main too. To add James to more branches, use Branches on this profile.");
  });

  it("pressing Add with no role picked says so under the role box and moves there, and adds no one", () => {
    const { rerender } = render(<ExistingPersonNotice person={james()} {...props} roleId="" />);
    expect(screen.queryByText("Pick a role.")).toBeNull(); // nothing said before Add is pressed
    fireEvent.click(screen.getByRole("button", { name: "Add James to Main" }));
    expect(screen.getByText("Pick a role.")).toBeTruthy();
    expect(screen.getByRole("combobox").getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("combobox"));
    expect(mockAssign).not.toHaveBeenCalled();
    rerender(<ExistingPersonNotice person={james()} {...props} roleId="r_staff" />); // a role picked
    expect(screen.queryByText("Pick a role.")).toBeNull();
    expect(screen.getByRole("combobox").getAttribute("aria-invalid")).toBe("false"); // no longer announced as missing
    expect(screen.getByRole("combobox").hasAttribute("aria-describedby")).toBe(false);
  });

  it("says nothing about more branches to someone who can't add them anywhere else", async () => {
    render(<ExistingPersonNotice person={james({ canAddElsewhere: false })} {...props} />);
    expect(screen.queryByText(/To add James to more branches/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add James to Main" }));
    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith("James Brown now works at Main too."));
  });

  it("the bookings switch in the box belongs to this branch", () => {
    const onBookableChange = vi.fn();
    render(<ExistingPersonNotice person={james()} {...props} onBookableChange={onBookableChange} />);
    fireEvent.click(screen.getByRole("switch"));
    expect(onBookableChange).toHaveBeenCalledWith(false);
  });

  it("stays on the form when adding here is refused", async () => {
    mockAssign.mockResolvedValue({ success: false, error: "Cannot assign a role above your level" });
    render(<ExistingPersonNotice person={james()} {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Add James to Main" }));
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("Cannot assign a role above your level"));
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("an email or a phone match both mean they already have an account: nothing to wave off", () => {
    const { rerender } = render(<ExistingPersonMessage person={james()} />);
    expect(screen.queryByRole("button", { name: /different person/ })).toBeNull();
    rerender(<ExistingPersonMessage person={james({ matchedBy: "email" })} />);
    expect(document.body.textContent).toContain("This email belongs to James Brown");
  });

  it("an inactive account elsewhere: says to make it active first, and offers no Add", () => {
    render(<><ExistingPersonMessage person={james({ isActive: false })} /><ExistingPersonNotice person={james({ isActive: false })} {...props} /></>);
    expect(document.body.textContent).toContain("James's account is inactive: someone who manages James at every branch must make it active again");
    expect(screen.queryByRole("button", { name: "Add James to Main" })).toBeNull();
  });

  it("someone already working here: says so, and links to their profile", () => {
    render(<><ExistingPersonMessage person={james({ worksHere: true, isActive: false })} /><ExistingPersonNotice person={james({ worksHere: true, isActive: false })} {...props} /></>);
    expect(document.body.textContent).toContain("This phone number belongs to James Brown, who already works here.James's account is inactive.");
    expect(screen.getByRole("link", { name: "Open James's profile" }).getAttribute("href")).toBe("/dashboard/staff/james");
    expect(screen.queryByRole("button", { name: "Add James to Main" })).toBeNull(); // nothing to add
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

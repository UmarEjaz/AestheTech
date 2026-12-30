// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";

const mockSave = vi.fn();
const mockRemove = vi.fn();
const mockToastSuccess = vi.fn();
const mockPush = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
vi.mock("@/lib/actions/staff-transfer", () => ({
  saveStaffBranch: (...a: unknown[]) => mockSave(...a),
  removeStaffFromBranch: (...a: unknown[]) => mockRemove(...a),
}));
const mockUpcoming = vi.fn();
const mockReassign = vi.fn();
vi.mock("@/lib/actions/staff-bookings", () => ({ getUpcomingBookings: (...a: unknown[]) => mockUpcoming(...a), reassignBooking: (...a: unknown[]) => mockReassign(...a) }));
vi.mock("sonner", () => ({ toast: { success: (...a: unknown[]) => mockToastSuccess(...a), error: vi.fn() } }));

import { StaffBranchesEditor } from "./staff-branches-editor";
import type { StaffBranchRow } from "@/lib/actions/staff-transfer";

const roles = [{ id: "r_admin", name: "Admin", slug: "admin" }, { id: "r_staff", name: "Staff", slug: "staff" }];
const rows: StaffBranchRow[] = [
  { salonId: "main", name: "Head Office", isMain: true, isCurrent: false, membership: { roleId: "r_admin", roleName: "Admin", isServiceProvider: false }, canEdit: false, bookingOnly: false, roles: [] },
  { salonId: "south", name: "South", isMain: false, isCurrent: true, membership: { roleId: "r_staff", roleName: "Staff", isServiceProvider: true }, canEdit: true, bookingOnly: false, roles },
  { salonId: "north", name: "North", isMain: false, isCurrent: false, membership: null, canEdit: true, bookingOnly: false, roles },
];
const booking = (id: string, clientName: string): object => ({ id, startTime: "2027-01-05T10:00:00.000Z", clientName, services: ["Haircut"], busyIds: [], offIds: [] });
const card = (name: string): HTMLElement => screen.getByText(name).closest("div.rounded-lg") as HTMLElement;

beforeEach((): void => {
  vi.clearAllMocks();
  mockSave.mockImplementation(async (a: { isServiceProvider?: boolean }) => ({ success: true, data: { id: "x", isServiceProvider: a.isServiceProvider ?? true } }));
  mockRemove.mockResolvedValue({ success: true, data: undefined });
  mockUpcoming.mockResolvedValue({ success: true, data: { total: 0, hasMore: false, items: [], reassignTo: null } });
});
/** The confirm box's Remove, once the bookings check has come back. */
async function clickRemove(): Promise<void> {
  const button = screen.getByRole("button", { name: "Remove" });
  await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
  fireEvent.click(button);
}

// What jsdom lacks for the role pickers (Radix Select), set once for the whole file
beforeAll((): void => {
  Element.prototype.hasPointerCapture = (): boolean => false;
  Element.prototype.releasePointerCapture = (): void => {};
  Element.prototype.scrollIntoView = (): void => {};
});

describe("StaffBranchesEditor", () => {
  it("shows a branch the viewer can't change as locked, with their place there", () => {
    render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    const main = within(card("Head Office"));
    expect(main.getByText("You can't change this branch")).toBeTruthy();
    expect(main.getByText("Admin · Doesn't take bookings")).toBeTruthy();
    expect(main.queryByRole("checkbox")).toBeNull();
  });

  it("switches their bookings off at one branch, and says so specifically", async () => {
    render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    const south = within(card("South"));
    expect(south.queryByRole("button", { name: "Save" })).toBeNull(); // nothing changed yet
    fireEvent.click(south.getByRole("switch"));
    fireEvent.click(south.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ userId: "sara", salonId: "south", editOnly: true, isServiceProvider: false })); // only what changed, and only if they still work there
    expect(mockToastSuccess).toHaveBeenCalledWith("Clients can no longer book Sara at South."); // her role wasn't changed here, so it isn't named (it may have been changed meanwhile)
  });

  it("a role change says the new role", async () => {
    render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    const south = within(card("South"));
    fireEvent.pointerDown(south.getByRole("combobox"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(screen.getByRole("option", { name: "Admin" }));
    fireEvent.click(south.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ userId: "sara", salonId: "south", editOnly: true, roleId: "r_admin" }));
    expect(mockToastSuccess).toHaveBeenCalledWith("Sara is now Admin at South, and can be booked there.");
  });

  it("keeps a role being picked when the page refreshes with another change (bookings switched off elsewhere)", () => {
    const { rerender } = render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    const south = within(card("South"));
    fireEvent.pointerDown(south.getByRole("combobox"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(screen.getByRole("option", { name: "Admin" }));
    const refreshed = rows.map((r) => (r.salonId === "south" ? { ...r, membership: { ...r.membership!, isServiceProvider: false } } : r));
    rerender(<StaffBranchesEditor userId="sara" personName="Sara" rows={refreshed} timezone="UTC" />);
    expect(within(card("South")).getByRole("combobox").textContent).toContain("Admin"); // the draft stays
    expect(within(card("South")).getByRole("switch").getAttribute("aria-checked")).toBe("false"); // the other field takes the new value
  });

  it("after its own save, a field it saved shows what's saved now, even if changed again meanwhile (no Save offered)", async () => {
    const { rerender } = render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    const south = within(card("South"));
    fireEvent.pointerDown(south.getByRole("combobox"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(screen.getByRole("option", { name: "Admin" }));
    fireEvent.click(south.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled());
    // Someone else made her Staff again before the page refreshed: that's what's saved, so that's what shows
    const refreshed = rows.map((r) => (r.salonId === "south" ? { ...r, membership: { ...r.membership!, isServiceProvider: false } } : r));
    rerender(<StaffBranchesEditor userId="sara" personName="Sara" rows={refreshed} timezone="UTC" />);
    expect(within(card("South")).getByRole("combobox").textContent).toContain("Staff");
    expect(within(card("South")).queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("after its own save, shows a change made just after it even when that puts things back as they were before the save", async () => {
    const { rerender } = render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    fireEvent.pointerDown(within(card("South")).getByRole("combobox"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(screen.getByRole("option", { name: "Admin" }));
    fireEvent.click(within(card("South")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled());
    expect(within(card("South")).queryByRole("button", { name: "Save" })).toBeNull(); // saved: not a draft any more
    expect(within(card("South")).getByRole("combobox").textContent).toContain("Admin"); // the page hasn't refreshed yet: what was saved stays
    // Someone else made her Staff again before the page refreshed: the refresh looks just like before the save
    rerender(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows.map((r) => ({ ...r }))} timezone="UTC" />);
    expect(within(card("South")).getByRole("combobox").textContent).toContain("Staff");
    expect(within(card("South")).queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("an unsaved add at a branch where someone else adds them first shows what they saved, and says so (no Save offered)", () => {
    const { rerender } = render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    fireEvent.click(within(card("North")).getByRole("checkbox"));
    fireEvent.pointerDown(within(card("North")).getByRole("combobox"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(screen.getByRole("option", { name: "Admin" }));
    const added = rows.map((r) => (r.salonId === "north" ? { ...r, membership: { roleId: "r_staff", roleName: "Staff", isServiceProvider: false } } : r));
    rerender(<StaffBranchesEditor userId="sara" personName="Sara" rows={added} timezone="UTC" />);
    const north = within(card("North"));
    expect(north.getByText("Someone else just added Sara here as Staff. Change it below if needed.")).toBeTruthy();
    expect(north.getByRole("combobox").textContent).toContain("Staff");
    expect(north.queryByRole("button", { name: "Save" })).toBeNull(); // Save would have changed their place without saying
  });

  it("when someone else adds them while this row's add is on its way, and this add is refused, shows what they saved (no Save offered)", async () => {
    let finish: (v: unknown) => void = () => {};
    mockSave.mockReturnValueOnce(new Promise((r) => { finish = r; }));
    const { rerender } = render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    fireEvent.click(within(card("North")).getByRole("checkbox"));
    fireEvent.pointerDown(within(card("North")).getByRole("combobox"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(screen.getByRole("option", { name: "Admin" }));
    fireEvent.click(within(card("North")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(within(card("North")).getByRole("checkbox").hasAttribute("disabled")).toBe(true));
    // The page refreshes with another manager's add while this one is still on its way...
    const added = rows.map((r) => (r.salonId === "north" ? { ...r, membership: { roleId: "r_staff", roleName: "Staff", isServiceProvider: false } } : r));
    rerender(<StaffBranchesEditor userId="sara" personName="Sara" rows={added} timezone="UTC" />);
    finish({ success: false, error: "Sara already works at North." }); // ...and this add is refused
    const north = within(card("North"));
    expect(await north.findByText("Someone else just added Sara here as Staff. Change it below if needed.")).toBeTruthy();
    expect(north.getByRole("combobox").textContent).toContain("Staff");
    expect(north.queryByRole("button", { name: "Save" })).toBeNull(); // a Save now would quietly change their place
  });

  it("a new pick made after its own save stays a draft when another change comes in later", async () => {
    const { rerender } = render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    const pick = (name: string): void => {
      fireEvent.pointerDown(within(card("South")).getByRole("combobox"), { button: 0, ctrlKey: false, pointerType: "mouse" });
      fireEvent.click(screen.getByRole("option", { name }));
    };
    pick("Admin");
    fireEvent.click(within(card("South")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled());
    const at = (roleId: string, isServiceProvider: boolean): StaffBranchRow[] => rows.map((r) => (r.salonId === "south" ? { ...r, membership: { ...r.membership!, roleId, isServiceProvider } } : r));
    rerender(<StaffBranchesEditor userId="sara" personName="Sara" rows={at("r_admin", true)} timezone="UTC" />); // the save comes back
    pick("Staff"); // a new draft
    rerender(<StaffBranchesEditor userId="sara" personName="Sara" rows={at("r_admin", false)} timezone="UTC" />); // bookings switched off elsewhere
    expect(within(card("South")).getByRole("combobox").textContent).toContain("Staff");
  });

  it("can't be changed while a save is on its way, and can again if it's refused", async () => {
    let finish: (v: unknown) => void = () => {};
    mockSave.mockReturnValueOnce(new Promise((r) => { finish = r; }));
    render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    const south = within(card("South"));
    fireEvent.click(south.getByRole("switch"));
    fireEvent.click(south.getByRole("button", { name: "Save" }));
    const controls = (): HTMLElement[] => [south.getByRole("checkbox"), south.getByRole("combobox"), south.getByRole("switch")];
    await waitFor(() => controls().forEach((c) => expect(c.hasAttribute("disabled")).toBe(true)));
    finish({ success: false, error: "Refused" });
    await waitFor(() => controls().forEach((c) => expect(c.hasAttribute("disabled")).toBe(false)));
  });

  it("adds them at a branch once a role is picked (none is picked for you), with bookings on by default", async () => {
    render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    const north = within(card("North"));
    fireEvent.click(north.getByRole("checkbox"));
    expect(north.queryByText("Pick a role.")).toBeNull(); // nothing said before Save is pressed
    fireEvent.click(north.getByRole("button", { name: "Save" })); // no role yet: refused, said under the box, and moved there
    expect(north.getByText("Pick a role.")).toBeTruthy();
    expect(document.activeElement).toBe(north.getByRole("combobox"));
    expect(mockSave).not.toHaveBeenCalled();
    fireEvent.pointerDown(north.getByRole("combobox"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(screen.getByRole("option", { name: "Staff" }));
    expect(north.queryByText("Pick a role.")).toBeNull(); // gone once one is picked
    fireEvent.click(north.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ userId: "sara", salonId: "north", roleId: "r_staff", isServiceProvider: true, addOnly: true })); // never an edit of a place added meanwhile
    expect(mockToastSuccess).toHaveBeenCalledWith("Sara now works at North as Staff and can be booked there.");
  });

  it("unticking a branch asks straight away whether to remove them", async () => {
    render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    const south = within(card("South"));
    fireEvent.click(south.getByRole("checkbox"));
    expect(mockRemove).not.toHaveBeenCalled(); // asks first
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(screen.getByText("Checking Sara's bookings at South…")).toBeTruthy(); // until they're counted
    expect(await screen.findByText(/Since you're signed in to South, this profile will close/)).toBeTruthy();
    await clickRemove();
    await waitFor(() => expect(mockRemove).toHaveBeenCalledWith("sara", "south"));
    expect(mockToastSuccess).toHaveBeenCalledWith("Sara no longer works at South.");
    // South is the branch you're using, so her profile here is gone: back to the staff list
    expect(mockPush).toHaveBeenCalledWith("/dashboard/staff");
  });

  it("stays on their profile after removing them from another branch", async () => {
    const both = rows.map((r) => (r.salonId === "north" ? { ...r, membership: { roleId: "r_staff", roleName: "Staff", isServiceProvider: false } } : r));
    render(<StaffBranchesEditor userId="sara" personName="Sara" rows={both} timezone="UTC" />);
    const north = within(card("North"));
    fireEvent.click(north.getByRole("checkbox"));
    expect(await screen.findByText(/To add Sara back later, tick "Works here" again/)).toBeTruthy();
    await clickRemove();
    await waitFor(() => expect(mockRemove).toHaveBeenCalledWith("sara", "north"));
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("cancelling the confirm box keeps them at the branch, still ticked", async () => {
    render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    fireEvent.click(within(card("South")).getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(mockRemove).not.toHaveBeenCalled();
    const south = within(card("South"));
    expect(south.getByRole("checkbox").getAttribute("aria-checked")).toBe("true");
    expect(south.queryByRole("button", { name: /Remove|Save/ })).toBeNull();
  });

  it("keeps the box open and says why when the removal is refused", async () => {
    mockRemove.mockResolvedValue({ success: false, error: "You can't remove the org owner." });
    render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    fireEvent.click(within(card("South")).getByRole("checkbox"));
    await clickRemove();
    await waitFor(() => expect(mockRemove).toHaveBeenCalled());
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(mockPush).not.toHaveBeenCalled();
  });
  it("ticking then unticking a branch they don't work at just undoes it, with no box", () => {
    render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    const north = within(card("North"));
    fireEvent.click(north.getByRole("checkbox"));
    fireEvent.click(north.getByRole("checkbox"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(north.getByText("Doesn't work here.")).toBeTruthy();
    expect(north.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("gives no add-back hint at a branch where you can't give them a role", async () => {
    const other = rows.map((r) => (r.salonId === "north" ? { ...r, roles: [], membership: { roleId: "r_staff", roleName: "Staff", isServiceProvider: true } } : r));
    render(<StaffBranchesEditor userId="sara" personName="Sara" rows={other} timezone="UTC" />);
    fireEvent.click(within(card("North")).getByRole("checkbox"));
    await waitFor(() => expect(screen.getByRole("alertdialog").textContent).toMatch(/removed from North's staff list/));
    expect(screen.getByRole("alertdialog").textContent).not.toMatch(/add Sara back/);
  });

  it("won't remove them while they have bookings to come there, counts down as those are reassigned, then allows it", async () => {
    mockUpcoming.mockResolvedValue({ success: true, data: { total: 2, hasMore: false, items: [booking("a1", "Maria Garcia"), booking("a2", "Ana Ruiz")], reassignTo: [{ id: "liam", name: "Liam Brown" }] } });
    mockReassign.mockResolvedValue({ success: true, data: { toName: "Liam Brown" } });
    render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    fireEvent.click(within(card("South")).getByRole("checkbox"));
    await waitFor(() => expect(screen.getByText(/Sara still has 2 upcoming bookings at South. Please reassign these bookings to another staff member before removing Sara from South\.$/)).toBeTruthy());
    expect(screen.getByRole("button", { name: "Remove" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("2 left to reassign")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    expect(mockUpcoming).toHaveBeenCalledWith({ userId: "sara", salonId: "south", after: null });
    for (const [n, client] of [[1, "Maria Garcia"], [0, "Ana Ruiz"]] as const) {
      const trigger = await screen.findByRole("combobox", { name: `Reassign ${client}'s booking` });
      await waitFor(() => expect(trigger.hasAttribute("disabled")).toBe(false));
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
      fireEvent.click(screen.getByRole("option", { name: "Liam Brown" }));
      if (n === 1) expect(await screen.findByText("1 left to reassign")).toBeTruthy();
    }
    expect(await screen.findByText("All bookings reassigned")).toBeTruthy();
    expect(screen.getAllByText(/Reassigned to Liam Brown/)).toHaveLength(2);
    await clickRemove();
    await waitFor(() => expect(mockRemove).toHaveBeenCalled());
  });

  it("switching their bookings off says it's for new bookings only and lists the ones they have", async () => {
    mockUpcoming.mockResolvedValue({ success: true, data: { total: 1, hasMore: false, items: [booking("a1", "Maria Garcia")], reassignTo: [{ id: "liam", name: "Liam Brown" }] } });
    render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    const south = within(card("South"));
    fireEvent.click(south.getByRole("switch"));
    await waitFor(() => expect(south.getByText(/Once saved, clients will no longer be able to book appointments with Sara at South. Sara's 1 upcoming booking will remain assigned to Sara unless you reassign it to another staff member below\./)).toBeTruthy());
    expect(south.getByText("Maria Garcia · Haircut")).toBeTruthy();
    expect(south.getByRole("button", { name: "Save" })).toBeTruthy(); // nothing forced: saving is still allowed
  });

  it("without permission to change appointments here, says who can reassign them", async () => {
    mockUpcoming.mockResolvedValue({ success: true, data: { total: 2, hasMore: false, items: [booking("a1", "Maria Garcia"), booking("a2", "Ana Ruiz")], reassignTo: null } });
    render(<StaffBranchesEditor userId="sara" personName="Sara" rows={rows} timezone="UTC" />);
    fireEvent.click(within(card("South")).getByRole("switch"));
    await waitFor(() => expect(screen.getByText(/Sara's 2 upcoming bookings will remain assigned to Sara\. Ask someone who can change appointments to reassign them\./)).toBeTruthy());
    expect(within(screen.getByRole("list", { name: "Upcoming bookings" })).queryByRole("combobox")).toBeNull();
  });

  it("at another branch, says to switch there to reassign", async () => {
    mockUpcoming.mockResolvedValue({ success: true, data: { total: 1, hasMore: false, items: [booking("a1", "Maria Garcia")], reassignTo: null } });
    const both = rows.map((r) => (r.salonId === "north" ? { ...r, membership: { roleId: "r_staff", roleName: "Staff", isServiceProvider: true } } : r));
    render(<StaffBranchesEditor userId="sara" personName="Sara" rows={both} timezone="UTC" />);
    fireEvent.click(within(card("North")).getByRole("checkbox"));
    await waitFor(() => expect(screen.getByText(/before removing Sara from North\. To reassign this booking, switch to North\./)).toBeTruthy());
    expect(screen.getByText("1 left to reassign")).toBeTruthy();
  });

  it("at another branch where you may not see appointments (only the count comes back), says who to ask instead", async () => {
    mockUpcoming.mockResolvedValue({ success: true, data: { total: 2, hasMore: false, items: [], reassignTo: null, countOnly: true } });
    const both = rows.map((r) => (r.salonId === "north" ? { ...r, membership: { roleId: "r_staff", roleName: "Staff", isServiceProvider: true } } : r));
    render(<StaffBranchesEditor userId="sara" personName="Sara" rows={both} timezone="UTC" />);
    fireEvent.click(within(card("North")).getByRole("checkbox"));
    await waitFor(() => expect(screen.getByText(/before removing Sara from North\. Ask someone who can change appointments at North to reassign them\./)).toBeTruthy());
  });
});

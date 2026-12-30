// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";

const mockUpcoming = vi.fn();
const mockReassign = vi.fn();
const mockToast = { success: vi.fn(), error: vi.fn() };
vi.mock("@/lib/actions/staff-bookings", () => ({
  getUpcomingBookings: (...a: unknown[]) => mockUpcoming(...a),
  reassignBooking: (...a: unknown[]) => mockReassign(...a),
}));
vi.mock("sonner", () => ({ toast: { success: (...a: unknown[]) => mockToast.success(...a), error: (...a: unknown[]) => mockToast.error(...a) } }));

beforeAll((): void => {
  // Radix Select needs these, which jsdom doesn't have
  Element.prototype.hasPointerCapture = (): boolean => false;
  Element.prototype.releasePointerCapture = (): void => {};
  Element.prototype.scrollIntoView = (): void => {};
});

import { UpcomingBookingsList } from "./upcoming-bookings-list";

const item = (n: number, extra: object = {}): object => ({ id: `a${n}`, startTime: `2027-01-05T10:${String(n % 60).padStart(2, "0")}:00.000Z`, clientName: `Client ${n}`, services: ["Haircut"], lineIds: [`l${n}`], busyIds: [], offIds: [], ...extra });
/** Ten bookings starting at number `from`, out of `total`. */
const pageFrom = (from: number, total = 1234, reassignTo: object[] | null = null): object => ({
  success: true,
  data: { total, hasMore: from + 10 <= total, before: from - 1, items: Array.from({ length: Math.min(10, total - from + 1) }, (_, i) => item(from + i)), reassignTo },
});
const people = [{ id: "liam", name: "Liam Brown" }, { id: "zoe", name: "Zoe Khan" }, { id: "ava", name: "Ava Lee" }];

beforeEach((): void => {
  vi.clearAllMocks();
  mockUpcoming.mockReset(); // drops any one-off answer a test left unused
  mockUpcoming.mockImplementation(async ({ after }: { after: { id: string } | null }) => pageFrom(after ? Number(after.id.slice(1)) + 1 : 1));
});

/** Open a booking's "Reassign to…" list. */
async function openPicker(name: string): Promise<void> {
  const trigger = await screen.findByRole("combobox", { name });
  await waitFor(() => expect(trigger.hasAttribute("disabled")).toBe(false));
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
}

describe("UpcomingBookingsList", () => {
  it("says when only the count came back (you may not see appointments there)", async () => {
    mockUpcoming.mockResolvedValue({ success: true, data: { total: 25, hasMore: false, before: 0, items: [], reassignTo: null, timezone: "UTC", countOnly: true } });
    const onStatus = vi.fn();
    render(<UpcomingBookingsList userId="sara" salonId="north" timezone="UTC" onStatus={onStatus} />);
    await waitFor(() => expect(onStatus).toHaveBeenCalledWith({ left: 25, canReassign: false, hidden: true }));
  });

  it("pages forward from the last booking shown, and back, and reports the count", async () => {
    const onStatus = vi.fn();
    render(<UpcomingBookingsList userId="sara" salonId="south" timezone="UTC" onStatus={onStatus} />);
    expect(screen.getByText(/Checking bookings/)).toBeTruthy();
    expect(await screen.findByText("1–10 of 1,234", undefined, { timeout: 5000 })).toBeTruthy();
    expect(onStatus).toHaveBeenCalledWith({ left: 1234, canReassign: false });
    expect(screen.getByRole("button", { name: "Previous page" }).hasAttribute("disabled")).toBe(true);
    const next = screen.getByRole("button", { name: "Next page" });
    await waitFor(() => expect(next.hasAttribute("disabled")).toBe(false));
    fireEvent.click(next);
    expect(await screen.findByText("11–20 of 1,234", undefined, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByText("Client 11 · Haircut")).toBeTruthy();
    expect(mockUpcoming).toHaveBeenLastCalledWith({ userId: "sara", salonId: "south", after: { startTime: "2027-01-05T10:10:00.000Z", id: "a10" } });
    const prev = screen.getByRole("button", { name: "Previous page" });
    await waitFor(() => expect(prev.hasAttribute("disabled")).toBe(false));
    fireEvent.click(prev);
    expect(await screen.findByText("1–10 of 1,234", undefined, { timeout: 5000 })).toBeTruthy();
  });

  it("has no page buttons for a short list, and no link out of the box", async () => {
    mockUpcoming.mockResolvedValue(pageFrom(1, 1));
    render(<UpcomingBookingsList userId="sara" salonId="south" timezone="UTC" onStatus={vi.fn()} />);
    await waitFor(() => expect(screen.getByText("Client 1 · Haircut")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Next page" })).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("shows nothing when there are none, and says so when loading fails", async () => {
    mockUpcoming.mockResolvedValue({ success: true, data: { total: 0, before: 0, hasMore: false, items: [], reassignTo: null } });
    const onStatus = vi.fn();
    const { container, unmount } = render(<UpcomingBookingsList userId="sara" salonId="south" timezone="UTC" onStatus={onStatus} />);
    await waitFor(() => expect(onStatus).toHaveBeenCalledWith({ left: 0, canReassign: false }));
    expect(container.textContent).toBe("");
    unmount();
    mockUpcoming.mockResolvedValue({ success: false, error: "nope" });
    const onFail = vi.fn();
    render(<UpcomingBookingsList userId="sara" salonId="south" timezone="UTC" onStatus={onFail} />);
    await waitFor(() => expect(screen.getByText(/Couldn't load the bookings/)).toBeTruthy());
    expect(onFail).toHaveBeenCalledWith(null);
  });

  it("offers Try again when the bookings didn't load, and loads them again", async () => {
    mockUpcoming.mockResolvedValueOnce({ success: false, error: "nope" }).mockResolvedValueOnce(pageFrom(1, 3));
    render(<UpcomingBookingsList userId="sara" salonId="south" timezone="UTC" onStatus={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }, { timeout: 5000 }));
    expect(await screen.findByText(/Client 1 ·/, undefined, { timeout: 5000 })).toBeTruthy();
    expect(mockUpcoming).toHaveBeenCalledTimes(2);
  });

  it("reassigns in the list, greys out anyone busy or not working then, and keeps the row ticked", async () => {
    const booking = item(1, { clientName: "Maria Garcia", busyIds: ["zoe"], offIds: ["ava"] });
    mockUpcoming.mockResolvedValue({ success: true, data: { total: 2, hasMore: false, items: [booking, item(2)], reassignTo: people } });
    mockReassign.mockResolvedValue({ success: true, data: { toName: "Liam Brown" } });
    const onStatus = vi.fn();
    render(<UpcomingBookingsList userId="sara" salonId="south" timezone="UTC" onStatus={onStatus} />);
    await openPicker("Reassign Maria Garcia's booking");
    const options = screen.queryAllByRole("option");
    expect(options.find((o) => o.textContent === "Zoe Khan (busy then)")?.getAttribute("aria-disabled")).toBe("true");
    expect(options.find((o) => o.textContent === "Ava Lee (not working then)")?.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(screen.getByRole("option", { name: "Liam Brown" }));
    await waitFor(() => expect(mockReassign).toHaveBeenCalledWith({ appointmentId: "a1", fromStaffId: "sara", toStaffId: "liam", seenStart: "2027-01-05T10:01:00.000Z", seenLines: ["l1"] }));
    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith("Maria Garcia's Haircut on Tue 5 Jan 2027, 10:01 AM is now with Liam Brown."));
    expect(await screen.findByText(/Reassigned to Liam Brown/)).toBeTruthy();
    expect(screen.getByText("Maria Garcia · Haircut")).toBeTruthy(); // still listed
    expect(onStatus).toHaveBeenLastCalledWith({ left: 1, canReassign: true });
    expect(mockUpcoming).toHaveBeenCalledTimes(1); // not read again
  });

  it("says to check the connection when a reassignment didn't reach the server, and keeps the list as it is", async () => {
    mockUpcoming.mockResolvedValue({ success: true, data: { total: 1, hasMore: false, items: [item(1)], reassignTo: [people[0]] } });
    mockReassign.mockRejectedValue(new Error("offline"));
    render(<UpcomingBookingsList userId="sara" salonId="south" timezone="UTC" onStatus={vi.fn()} />);
    await openPicker("Reassign Client 1's booking");
    fireEvent.click(screen.getByRole("option", { name: "Liam Brown" }));
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("Couldn't reassign this booking. Check the connection and try again."));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); // let any reload it might start begin
    expect(mockUpcoming).toHaveBeenCalledTimes(1);
  });

  it("after a refusal, the list loads again and what was already reassigned stays ticked, in time order", async () => {
    const first = { success: true, data: { total: 3, hasMore: false, items: [item(1), item(2), item(3)], reassignTo: [people[0]] } };
    mockUpcoming.mockResolvedValueOnce(first).mockResolvedValue({ success: true, data: { total: 2, hasMore: false, items: [item(2), item(3)], reassignTo: [people[0]] } }); // 1 is Liam's now
    mockReassign.mockResolvedValueOnce({ success: true, data: { toName: "Liam Brown" } }).mockResolvedValueOnce({ success: false, error: "Liam Brown is already booked at that time." });
    const onStatus = vi.fn();
    render(<UpcomingBookingsList userId="sara" salonId="south" timezone="UTC" onStatus={onStatus} />);
    await openPicker("Reassign Client 1's booking");
    fireEvent.click(screen.getByRole("option", { name: "Liam Brown" }));
    expect(await screen.findByText(/Reassigned to Liam Brown/)).toBeTruthy();
    await openPicker("Reassign Client 2's booking");
    fireEvent.click(screen.getByRole("option", { name: "Liam Brown" }));
    await waitFor(() => expect(mockUpcoming).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onStatus).toHaveBeenLastCalledWith({ left: 2, canReassign: true }));
    expect(screen.getByText(/Reassigned to Liam Brown/)).toBeTruthy(); // still ticked
    expect(screen.getAllByText(/^Client \d · Haircut$/).map((e) => e.textContent)).toEqual(["Client 1 · Haircut", "Client 2 · Haircut", "Client 3 · Haircut"]);
    // A reassignment after that counts only what's still listed as theirs
    mockReassign.mockResolvedValueOnce({ success: true, data: { toName: "Liam Brown" } });
    await openPicker("Reassign Client 3's booking");
    fireEvent.click(screen.getByRole("option", { name: "Liam Brown" }));
    await waitFor(() => expect(onStatus).toHaveBeenLastCalledWith({ left: 1, canReassign: true }));
  });

  it("after a refusal, one given back to them meanwhile isn't ticked, and another list (other dates) starts fresh", async () => {
    const page = { success: true, data: { total: 2, hasMore: false, items: [item(1), item(2)], reassignTo: [people[0]] } };
    mockUpcoming.mockResolvedValue(page); // 1 comes back as theirs on the reload
    mockReassign.mockResolvedValueOnce({ success: true, data: { toName: "Liam Brown" } }).mockResolvedValueOnce({ success: false, error: "Liam Brown is already booked at that time." });
    const { rerender } = render(<UpcomingBookingsList userId="sara" salonId="south" timezone="UTC" within={{ from: "2027-01-05", to: "2027-01-06" }} onStatus={vi.fn()} />);
    await openPicker("Reassign Client 1's booking");
    fireEvent.click(screen.getByRole("option", { name: "Liam Brown" }));
    expect(await screen.findByText(/Reassigned to Liam Brown/)).toBeTruthy();
    await openPicker("Reassign Client 2's booking");
    fireEvent.click(screen.getByRole("option", { name: "Liam Brown" }));
    await waitFor(() => expect(mockUpcoming).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText(/Reassigned to/)).toBeNull()); // theirs again, so it can be reassigned
    expect(await screen.findByRole("combobox", { name: "Reassign Client 1's booking" })).toBeTruthy();
    // Tick one, get a refusal, then the dates change while its reload is still loading: the new list keeps no ticks
    mockReassign.mockResolvedValueOnce({ success: true, data: { toName: "Liam Brown" } }).mockResolvedValueOnce({ success: false, error: "Liam Brown is already booked at that time." });
    mockUpcoming.mockResolvedValue({ success: true, data: { total: 1, hasMore: false, items: [item(2)], reassignTo: [people[0]] } });
    await openPicker("Reassign Client 1's booking");
    fireEvent.click(screen.getByRole("option", { name: "Liam Brown" }));
    expect(await screen.findByText(/Reassigned to Liam Brown/)).toBeTruthy();
    let release = (): void => {};
    mockUpcoming.mockImplementationOnce(() => new Promise((r) => { release = (): void => r(page); })); // the reload after the refusal, held open
    await openPicker("Reassign Client 2's booking");
    fireEvent.click(screen.getByRole("option", { name: "Liam Brown" }));
    await waitFor(() => expect(mockUpcoming).toHaveBeenCalledTimes(3)); // that reload is under way...
    rerender(<UpcomingBookingsList userId="sara" salonId="south" timezone="UTC" within={{ from: "2027-01-07", to: "2027-01-08" }} onStatus={vi.fn()} />);
    await waitFor(() => expect(mockUpcoming).toHaveBeenLastCalledWith(expect.objectContaining({ within: { from: "2027-01-07", to: "2027-01-08" } }))); // ...when the dates change
    await act(async () => { release(); await new Promise((r) => setTimeout(r, 20)); }); // the old reload's answer comes too late to count
    expect(screen.queryByText(/Reassigned to/)).toBeNull();
    expect(screen.queryByText("Client 1 · Haircut")).toBeNull();
  });

  it("shows why a reassignment was refused, and says when no one else takes bookings", async () => {
    mockUpcoming.mockResolvedValue({ success: true, data: { total: 1, hasMore: false, items: [item(1)], reassignTo: [people[0]] } });
    mockReassign.mockResolvedValue({ success: false, error: "Liam Brown is already booked at that time." });
    const { unmount } = render(<UpcomingBookingsList userId="sara" salonId="south" timezone="UTC" onStatus={vi.fn()} />);
    await openPicker("Reassign Client 1's booking");
    fireEvent.click(screen.getByRole("option", { name: "Liam Brown" }));
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("Liam Brown is already booked at that time."));
    expect(screen.queryByText(/Reassigned to/)).toBeNull();
    await waitFor(() => expect(mockUpcoming).toHaveBeenCalledTimes(2)); // loaded again, so the next try uses the list as it is now
    unmount();
    mockUpcoming.mockResolvedValue({ success: true, data: { total: 1, hasMore: false, items: [item(1)], reassignTo: [] } });
    render(<UpcomingBookingsList userId="sara" salonId="south" timezone="UTC" onStatus={vi.fn()} />);
    expect(await screen.findByText("No one else is available to take this booking.")).toBeTruthy();
  });
});

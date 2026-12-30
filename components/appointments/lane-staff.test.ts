import { describe, it, expect } from "vitest";
import { offOn, lanesFor, type DaysOff, withDaysOff, laneTimeOff, bookableNow } from "./lane-staff";
import type { AppointmentListItem } from "@/lib/actions/appointment";

const appt = (...staff: { id: string; firstName: string; lastName?: string | null; daysOff?: DaysOff[] }[]): AppointmentListItem =>
  ({ services: staff.map((s) => ({ staff: s })) }) as unknown as AppointmentListItem;
const liam = { id: "liam", firstName: "Liam", lastName: "Brown" };

describe("lanesFor", () => {
  it("adds a closed lane, once, for anyone with bookings in view who can't take new ones", () => {
    const lanes = lanesFor([liam], [appt({ id: "zoe", firstName: "Zoe", lastName: null }, liam), appt({ id: "emma", firstName: "Emma", lastName: "Wilson" }), appt({ id: "zoe", firstName: "Zoe" })], []);
    expect(lanes).toEqual([
      liam,
      { id: "emma", firstName: "Emma", lastName: "Wilson", closed: true },
      { id: "zoe", firstName: "Zoe", lastName: "", closed: true },
    ]);
  });

  it("keeps a closed lane's time off, so the calendar marks those days and won't take a drop there", () => {
    const off = [{ from: "2026-12-15", to: "2026-12-15", reason: "Holiday", addedBy: "Sara Khan" }];
    expect(lanesFor([liam], [appt({ id: "zoe", firstName: "Zoe", daysOff: off })], [])[1]).toEqual({ id: "zoe", firstName: "Zoe", lastName: "", closed: true, daysOff: off });
  });

  it("when the staff list couldn't be loaded, shows everyone with bookings without calling them closed", () => {
    expect(lanesFor([], [appt({ id: "zoe", firstName: "Zoe" })], [], false)).toEqual([{ id: "zoe", firstName: "Zoe", lastName: "", closed: false, daysOff: undefined }]);
  });

  it("when the staff list couldn't be loaded, keeps the chosen staff's bookings in view when the view is filtered", () => {
    const zoe = { id: "zoe", firstName: "Zoe" };
    expect(lanesFor([], [appt(zoe, liam)], ["zoe"], false)).toEqual([{ id: "zoe", firstName: "Zoe", lastName: "", closed: false, daysOff: undefined }]);
  });

  it("keeps a chosen person's bookings in view when the view is filtered, as a closed lane if they can't take new ones", () => {
    const zoe = { id: "zoe", firstName: "Zoe" };
    expect(lanesFor([liam], [appt(zoe, liam)], ["zoe"])).toEqual([{ id: "zoe", firstName: "Zoe", lastName: "", closed: true, daysOff: undefined }]);
  });

  it("shows only the chosen staff when the view is filtered", () => {
    const emma = { id: "emma", firstName: "Emma", lastName: "Wilson" };
    expect(lanesFor([liam, emma], [appt({ id: "zoe", firstName: "Zoe" })], ["emma"])).toEqual([emma]);
  });
});

describe("bookableNow", () => {
  const emma = { id: "emma", firstName: "Emma", lastName: "Wilson" };
  it("uses the Staff view's fresher list (a change made in another tab), even when the page's couldn't load", () => {
    const given = [liam];
    expect(bookableNow(given, { given, staff: [liam, emma] })).toEqual([liam, emma]);
    expect(bookableNow(null, { given: null, staff: [emma] })).toEqual([emma]);
  });

  it("uses the page's list when there's nothing fresher, or the page loaded its list again since", () => {
    expect(bookableNow([liam], null)).toEqual([liam]);
    expect(bookableNow(null, null)).toBeNull();
    expect(bookableNow([emma], { given: [liam], staff: [liam] })).toEqual([emma]);
  });
});

describe("offOn", () => {
  it("finds the time off covering a day, first and last day included", () => {
    const off = { from: "2026-12-24", to: "2026-12-26", reason: null };
    const emma = { id: "emma", firstName: "Emma", lastName: "Wilson", daysOff: [off] };
    expect(offOn(emma, "2026-12-24")).toBe(off);
    expect(offOn(emma, "2026-12-26")).toBe(off);
    expect(offOn(emma, "2026-12-27")).toBeNull();
    expect(offOn({ id: "liam", firstName: "Liam", lastName: "" }, "2026-12-24")).toBeNull();
  });
});

describe("withDaysOff", () => {
  const off = { from: "2026-11-01", to: "2026-11-01", reason: "Sick", addedBy: null };
  const coming = { from: "2026-12-24", to: "2026-12-26", reason: "Holiday", addedBy: null };
  const january = { from: "2027-01-05", to: "2027-01-05", reason: null, addedBy: null };

  it("adds the time off loaded for the days in view to whoever it's for, keeping theirs for other days", () => {
    const emma = { id: "emma", firstName: "Emma", lastName: "Wilson", daysOff: [coming] };
    const liam = { id: "liam", firstName: "Liam", lastName: "Brown" };
    const [e, l] = withDaysOff([emma, liam], { from: "2026-11-01", to: "2026-11-07", byStaff: { emma: [off] } });
    expect(e.daysOff).toEqual([coming, off]);
    expect(l).toBe(liam); // nothing changed for him: the same object
  });

  it("drops time off removed meanwhile on the days in view, and keeps what they came with for other days", () => {
    const emma = { id: "emma", firstName: "Emma", lastName: "Wilson", daysOff: [coming, january] };
    const [e] = withDaysOff([emma], { from: "2026-12-20", to: "2026-12-26", byStaff: {} }); // none left on those days
    expect(e.daysOff).toEqual([january]);
    expect(offOn(e, "2026-12-24")).toBeNull();
  });

  it("lists time off they came with, and that was loaded too, once", () => {
    const emma = { id: "emma", firstName: "Emma", lastName: "Wilson", daysOff: [coming] };
    expect(withDaysOff([emma], { from: "2026-12-20", to: "2026-12-26", byStaff: { emma: [{ ...coming }] } })[0]).toBe(emma);
  });

  it("keeps what they came with when time off couldn't be loaded", () => {
    const emma = { id: "emma", firstName: "Emma", lastName: "Wilson", daysOff: [coming] };
    expect(withDaysOff([emma], null)[0]).toBe(emma);
  });
});

describe("laneTimeOff", () => {
  it("gives the time off loaded for those days, or null when it couldn't be loaded, so the calendar can say so", async () => {
    const byStaff = { emma: [{ from: "2026-11-01", to: "2026-11-01", reason: null, addedBy: null }] };
    expect(await laneTimeOff(Promise.resolve({ success: true, data: byStaff }), "2026-11-01", "2026-11-07")).toEqual({ from: "2026-11-01", to: "2026-11-07", byStaff });
    expect(await laneTimeOff(Promise.resolve({ success: false, error: "You don't have permission to do this." }), "2026-11-01", "2026-11-07")).toBeNull();
    expect(await laneTimeOff(Promise.reject(new Error("connection dropped")), "2026-11-01", "2026-11-07")).toBeNull();
  });
});

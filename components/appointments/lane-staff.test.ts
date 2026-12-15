import { describe, it, expect } from "vitest";
import { offOn, lanesFor, type DaysOff, withDaysOff, laneTimeOff } from "./lane-staff";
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

  it("shows only the chosen staff when the view is filtered", () => {
    const emma = { id: "emma", firstName: "Emma", lastName: "Wilson" };
    expect(lanesFor([liam, emma], [appt({ id: "zoe", firstName: "Zoe" })], ["emma"])).toEqual([emma]);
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
  it("adds the time off loaded for the days in view to whoever it's for, and leaves the rest as they were", () => {
    const off = { from: "2026-11-01", to: "2026-11-01", reason: "Sick", addedBy: null };
    const coming = { from: "2026-12-24", to: "2026-12-26", reason: "Holiday", addedBy: null };
    const emma = { id: "emma", firstName: "Emma", lastName: "Wilson", daysOff: [coming] };
    const liam = { id: "liam", firstName: "Liam", lastName: "Brown" };
    const [e, l] = withDaysOff([emma, liam], { emma: [off] });
    expect(e.daysOff).toEqual([coming, off]);
    expect(l).toBe(liam);
  });

  it("adds time off they already came with only once", () => {
    const coming = { from: "2026-12-24", to: "2026-12-26", reason: "Holiday", addedBy: null };
    const emma = { id: "emma", firstName: "Emma", lastName: "Wilson", daysOff: [coming] };
    expect(withDaysOff([emma], { emma: [{ ...coming }] })[0]).toBe(emma);
  });
});

describe("laneTimeOff", () => {
  it("gives the time off loaded, or none when it couldn't be loaded, so the lanes still show", async () => {
    const off = { emma: [{ from: "2026-11-01", to: "2026-11-01", reason: null, addedBy: null }] };
    expect(await laneTimeOff(Promise.resolve({ success: true, data: off }))).toBe(off);
    expect(await laneTimeOff(Promise.resolve({ success: false, error: "Unauthorized" }))).toEqual({});
    expect(await laneTimeOff(Promise.reject(new Error("connection dropped")))).toEqual({});
  });
});

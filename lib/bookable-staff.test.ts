import { describe, it, expect } from "vitest";
import { activeMemberAt, bookableStaffAt, familiarStaffIds, pastStaffAfter } from "./bookable-staff";

describe("who can be booked at a salon", () => {
  it("active members who take bookings at THAT branch, with an active account, never a super admin", () => {
    expect(bookableStaffAt("north")).toEqual({
      salonId: "north",
      isActive: true,
      isServiceProvider: true, // set per branch, on the membership
      user: { isActive: true, isSuperAdmin: false },
    });
  });
});

describe("putting a booking back with someone who had it", () => {
  it("allows active members there, taking new bookings or not", () => {
    expect(activeMemberAt("north")).toEqual({ salonId: "north", isActive: true, user: { isActive: true, isSuperAdmin: false } });
  });

  it("knows who is on a booking now or had it before, once each", () => {
    expect(familiarStaffIds({ services: [{ staffId: "olivia" }, { staffId: "james" }, { staffId: "olivia" }], pastStaffIds: ["emma", "james"] })).toEqual(["olivia", "james", "emma"]);
  });

  it("remembers whoever was taken off, and nothing when nobody was", () => {
    expect(pastStaffAfter([], ["emma"], ["olivia"])).toEqual(["emma"]);
    expect(pastStaffAfter(["james"], ["emma", "liam"], ["olivia", "liam"])).toEqual(["james", "emma"]);
    expect(pastStaffAfter(["emma"], ["emma"], ["olivia"])).toBeNull(); // already remembered
    expect(pastStaffAfter([], ["emma"], ["emma"])).toBeNull();
  });
});


// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/actions/staff-bookings", () => ({ getUpcomingBookings: vi.fn(), reassignBooking: vi.fn() }));

import { elsewhereHint } from "./branch-bookings-notices";

describe("elsewhereHint", () => {
  it("says to switch to another branch, or who to ask when switching wouldn't help", () => {
    expect(elsewhereHint(1, { isCurrent: false, name: "North" })).toBe(" To reassign this booking, switch to North.");
    // Only the count was given: you may not see appointments there, so switching wouldn't let you reassign them
    expect(elsewhereHint(2, { isCurrent: false, name: "North" }, true)).toBe(" Ask someone who can change appointments at North to reassign them.");
    expect(elsewhereHint(1, { isCurrent: true, name: "South" }, true)).toBe(" Ask someone who can change appointments to reassign it.");
  });
});

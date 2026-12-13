import { describe, it, expect, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { weeklyShiftsOverlap } from "./schedule-conflicts";

// A fixed start, so the year of weeks looked at never depends on today's date. Mon 4 Jan 2027.
const FROM = new Date("2027-01-04T00:00:00Z");
const shift = (dayOfWeek: number, startTime: string, endTime: string, tz: string): { dayOfWeek: number; startTime: string; endTime: string; tz: string } => ({ dayOfWeek, startTime, endTime, tz });

describe("weeklyShiftsOverlap", () => {
  it("in one timezone, compares clock times on the same day, and back-to-back shifts don't clash", () => {
    expect(weeklyShiftsOverlap(shift(1, "09:00", "13:00", "UTC"), shift(1, "12:00", "18:00", "UTC"), FROM)).toBe(true);
    expect(weeklyShiftsOverlap(shift(1, "09:00", "13:00", "UTC"), shift(1, "13:00", "18:00", "UTC"), FROM)).toBe(false);
    expect(weeklyShiftsOverlap(shift(1, "09:00", "13:00", "UTC"), shift(2, "09:00", "13:00", "UTC"), FROM)).toBe(false);
  });

  it("across timezones, compares when they really happen: Monday 09:00 in Karachi is 04:00 in London", () => {
    const karachi = shift(1, "09:00", "10:00", "Asia/Karachi"); // 04:00-05:00 UTC, all year (no clock changes)
    expect(weeklyShiftsOverlap(shift(1, "09:00", "10:00", "Europe/London"), karachi, FROM)).toBe(false);
    expect(weeklyShiftsOverlap(shift(1, "04:00", "05:00", "Europe/London"), karachi, FROM)).toBe(true); // in winter London is UTC
  });

  it("finds a clash on another day of the week, and one that only happens once the clocks change", () => {
    // Sunday 22:00-23:59 in New York is Monday 03:00-04:59 UTC in winter
    expect(weeklyShiftsOverlap(shift(0, "22:00", "23:59", "America/New_York"), shift(1, "03:30", "04:00", "UTC"), FROM)).toBe(true);
    // Monday 08:00-09:00 London vs 09:00-10:00 Berlin: the same moment all year (both change clocks on the same dates)
    expect(weeklyShiftsOverlap(shift(1, "08:00", "09:00", "Europe/London"), shift(1, "09:00", "10:00", "Europe/Berlin"), FROM)).toBe(true);
    // 08:00 New York is 13:00 London nearly all year. But the US moves its clocks weeks before the UK: in those
    // weeks it's 12:00 London. So a London shift at 12:00 clashes only then, and is caught; one at 11:00 never does.
    const newYork = shift(1, "08:00", "08:30", "America/New_York");
    expect(weeklyShiftsOverlap(shift(1, "12:00", "12:30", "Europe/London"), newYork, FROM)).toBe(true);
    expect(weeklyShiftsOverlap(shift(1, "12:00", "12:30", "Europe/London"), newYork, new Date("2027-04-05T00:00:00Z"))).toBe(true); // the year ahead still includes next March
    expect(weeklyShiftsOverlap(shift(1, "11:00", "11:30", "Europe/London"), newYork, FROM)).toBe(false);
  });
});

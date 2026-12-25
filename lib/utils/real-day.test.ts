import { describe, it, expect } from "vitest";
import { isRealDay } from "./real-day";

describe("isRealDay", () => {
  it("accepts a real day, and refuses one that rolls over or isn't a date at all, without throwing", () => {
    expect(isRealDay("2026-12-12")).toBe(true);
    expect(isRealDay("2028-02-29")).toBe(true); // a leap day
    expect(isRealDay("2026-02-31")).toBe(false);
    expect(isRealDay("2027-13-01")).toBe(false);
    expect(isRealDay("2027-00-10")).toBe(false);
  });
});

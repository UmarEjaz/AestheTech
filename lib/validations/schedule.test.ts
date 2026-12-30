import { describe, it, expect } from "vitest";
import { canSaveWeek } from "./schedule";

describe("canSaveWeek (whether the week editor's Edit is offered)", () => {
  it("a first week needs permission to add shifts", () => {
    expect(canSaveWeek(0, [true, false, false])).toBe(true);
    expect(canSaveWeek(0, [false, true, true])).toBe(false);
  });

  it("with shifts, needs permission to change them, or to add and remove (swapping every day for new ones)", () => {
    expect(canSaveWeek(3, [false, true, false])).toBe(true);
    expect(canSaveWeek(3, [true, false, true])).toBe(true);
    expect(canSaveWeek(7, [true, false, true])).toBe(false); // every day has a shift: no free day to swap to
    expect(canSaveWeek(3, [true, false, false])).toBe(false); // adding a day still keeps the others, a change
    expect(canSaveWeek(3, [false, false, true])).toBe(false); // a week can't be emptied, so one is kept
  });
});

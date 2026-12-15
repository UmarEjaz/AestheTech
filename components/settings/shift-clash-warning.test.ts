import { describe, it, expect } from "vitest";
import { shiftClashWarning } from "./shift-clash-warning";

describe("shiftClashWarning", () => {
  it("lists each clash, then says where to fix them", () => {
    expect(shiftClashWarning(["Emma Wilson's Monday 09:00–10:00 shift here now overlaps their Monday 09:00–10:00 shift at London.", "…and 2 more."]))
      .toBe("Emma Wilson's Monday 09:00–10:00 shift here now overlaps their Monday 09:00–10:00 shift at London. …and 2 more. Change one of them on the Schedules page.");
  });
});

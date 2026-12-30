import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { busySegments } from "./appointment-segments";

describe("busySegments", () => {
  const t = (h: number, m = 0): number => Date.UTC(2027, 0, 5, h, m);

  it("stretches a part to its stored busy window's end (a repeat booking's buffer), never shortens it", () => {
    expect(busySegments(t(10), [{ staffId: "emma", duration: 30, segmentEnd: new Date(t(10, 45)) }])).toEqual([{ staffId: "emma", startMs: t(10), endMs: t(10, 45) }]);
    expect(busySegments(t(10), [{ staffId: "emma", duration: 30, segmentEnd: new Date(t(10, 15)) }, { staffId: "liam", duration: 30 }])).toEqual([
      { staffId: "emma", startMs: t(10), endMs: t(10, 30) },
      { staffId: "liam", startMs: t(10, 30), endMs: t(11) },
    ]);
  });
});

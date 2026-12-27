import { describe, it, expect, vi } from "vitest";
import { Prisma } from "@prisma/client";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { holdStaffAtBranch, StaffAway, StaffGone } from "./staff-providers";
import { isSerializationFailure } from "./db-retry";

const txWith = (rows: { userId: string }[]): { $queryRaw: ReturnType<typeof vi.fn> } => ({ $queryRaw: vi.fn(async () => rows) });

describe("holdStaffAtBranch: a booking's people still work at the branch while it's saved", () => {
  it("holds everyone's place (a shared hold, so bookings for one person don't queue) and lets the save go on", async () => {
    const tx = txWith([{ userId: "emma" }, { userId: "sara" }]);
    await expect(holdStaffAtBranch(tx as never, ["emma", "sara", "emma"], "north")).resolves.toBeUndefined();
    const [sql, ...values] = tx.$queryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    expect(sql.join("?")).toContain("FOR SHARE");
    expect(values).toContain("north");
  });

  it("refuses when someone was removed from the branch meanwhile, with a message saying what to do", async () => {
    const tx = txWith([{ userId: "emma" }]);
    const refused = holdStaffAtBranch(tx as never, ["emma", "sara"], "north");
    await expect(refused).rejects.toBeInstanceOf(StaffGone);
    await expect(refused).rejects.toThrow("no longer works at this branch");
  });

  it("holds their account too, and counts a switched-off account as gone", async () => {
    const tx = txWith([]); // Emma's account was switched off: her row doesn't come back
    await expect(holdStaffAtBranch(tx as never, ["emma"], "north")).rejects.toBeInstanceOf(StaffGone);
    const [sql] = tx.$queryRaw.mock.calls[0] as [TemplateStringsArray];
    expect(sql.join("?")).toContain('JOIN users u ON u.id = us."userId"');
    expect(sql.join("?")).toContain('u."isActive" = true FOR SHARE'); // switching it off, or saving time off, waits for this save
  });

  it("then reads their time off through this save, and refuses with who and when if they're off then", async () => {
    const day = new Date("2027-01-05T00:00:00Z");
    const tx = {
      ...txWith([{ userId: "emma" }]),
      settings: { findFirst: vi.fn(async () => ({ timezone: "UTC" })) },
      schedule: { findMany: vi.fn(async () => []) },
      timeOff: { findMany: vi.fn(async () => [{ staffId: "emma", startDate: day, endDate: day, reason: "Medical" }]) },
      user: { findUnique: vi.fn(async () => ({ firstName: "Emma", lastName: "Wilson" })) },
    };
    const at = { staffId: "emma", startMs: Date.parse("2027-01-05T10:00:00Z"), endMs: Date.parse("2027-01-05T10:30:00Z") };
    const refused = holdStaffAtBranch(tx as never, ["emma"], "north", [at]);
    await expect(refused).rejects.toBeInstanceOf(StaffAway);
    await expect(refused).rejects.toThrow("Emma Wilson is off on Tue 5 Jan."); // not why
    expect(tx.timeOff.findMany).toHaveBeenCalled(); // through the save itself, after the hold
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.timeOff.findMany.mock.invocationCallOrder[0]);
    // With no slices to check, it reads no time off at all
    tx.timeOff.findMany.mockClear();
    await expect(holdStaffAtBranch(tx as never, ["emma"], "north")).resolves.toBeUndefined();
    expect(tx.timeOff.findMany).not.toHaveBeenCalled();
  });

  it("reads their weekly hours through this save too, so hours narrowed just before it are seen; a reopened booking checks time off only", async () => {
    const tx = {
      ...txWith([{ userId: "emma" }]),
      settings: { findFirst: vi.fn(async () => ({ timezone: "UTC" })) },
      schedule: { findMany: vi.fn(async () => [{ staffId: "emma", dayOfWeek: 2, startTime: "12:00", endTime: "18:00", isAvailable: true }]) }, // Tuesdays from 12:00 now
      timeOff: { findMany: vi.fn(async () => []) },
      user: { findUnique: vi.fn(async () => ({ firstName: "Emma", lastName: "Wilson" })) },
    };
    const at = { staffId: "emma", startMs: Date.parse("2027-01-05T10:00:00Z"), endMs: Date.parse("2027-01-05T10:30:00Z") }; // Tue 10:00
    await expect(holdStaffAtBranch(tx as never, ["emma"], "north", [at])).rejects.toThrow("Emma Wilson isn't working at that time (Emma works 12:00 PM–6:00 PM on Tuesdays).");
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.schedule.findMany.mock.invocationCallOrder[0]); // after the hold
    await expect(holdStaffAtBranch(tx as never, ["emma"], "north", [at], false)).resolves.toBeUndefined(); // reopened: theirs already, hours not checked again
  });

  it("asks nothing when nobody changes", async () => {
    const tx = txWith([]);
    await holdStaffAtBranch(tx as never, [], "north");
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });
});

describe("isSerializationFailure: someone else got there first, so the save is tried again", () => {
  const known = (code: string, meta?: Record<string, unknown>): Prisma.PrismaClientKnownRequestError => new Prisma.PrismaClientKnownRequestError("x", { code, clientVersion: "6", meta });
  it("covers a normal query's write conflict and the same database error from a raw query, nothing else", () => {
    expect(isSerializationFailure(known("P2034"))).toBe(true);
    expect(isSerializationFailure(known("P2010", { code: "40001" }))).toBe(true);
    expect(isSerializationFailure(known("P2010", { code: "42P01" }))).toBe(false);
    expect(isSerializationFailure(known("P2002"))).toBe(false);
    expect(isSerializationFailure(new Error("boom"))).toBe(false);
  });
});

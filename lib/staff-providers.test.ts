import { describe, it, expect, vi } from "vitest";
import { Prisma } from "@prisma/client";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { holdStaffAtBranch, StaffGone } from "./staff-providers";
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

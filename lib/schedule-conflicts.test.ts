import { describe, it, expect, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type { Prisma } from "@prisma/client";
import { lockStaffHours, overlapRefusal, refusalText, shiftsOverlappingElsewhere, weeklyShiftsOverlap } from "./schedule-conflicts";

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

const all = async (): Promise<boolean> => true; // a reader who may see every branch's schedules

describe("shiftsOverlappingElsewhere", () => {
  // Emma works Monday 09:00-10:00 at Karachi (this branch) and at London. Moving Karachi to London's time makes them the same hour.
  const here = [{ staffId: "emma", dayOfWeek: 1, startTime: "09:00", endTime: "10:00", staff: { firstName: "Emma", lastName: "Wilson" } }];
  const london = [{ staffId: "emma", dayOfWeek: 1, startTime: "09:00", endTime: "10:00", salon: { name: "London", settings: { timezone: "Europe/London" } } }];
  const dbWith = (mine: object[], theirs: object[]): { db: Prisma.TransactionClient; findMany: ReturnType<typeof vi.fn> } => {
    const findMany = vi.fn().mockResolvedValueOnce(mine).mockResolvedValueOnce(theirs);
    return { db: { schedule: { findMany } } as unknown as Prisma.TransactionClient, findMany };
  };

  it("with the current timezone given, leaves out what overlaps already: only what the change would add", async () => {
    // Already on Dubai time, Emma's 09:00-10:00 here is 05:00-06:00 UTC: no overlap with London yet, so moving to London adds one
    expect((await shiftsOverlappingElsewhere(dbWith(here, london).db, "karachi", "Europe/London", { from: FROM, describes: all, except: "Asia/Dubai" })).clashes).toHaveLength(1);
    // Already on London time (overlapping), a change to Europe/Dublin (the same clock in winter) adds nothing new
    expect(await shiftsOverlappingElsewhere(dbWith(here, london).db, "karachi", "Europe/Dublin", { from: FROM, describes: all, except: "Europe/London" })).toEqual({ clashes: [], more: 0 });
  });

  it("names each working shift here that overlaps one of theirs at another branch", async () => {
    const { db, findMany } = dbWith(here, london);
    expect(await shiftsOverlappingElsewhere(db, "karachi", "Europe/London", { from: FROM, describes: all })).toEqual({ clashes: ["Emma Wilson's Monday 09:00–10:00 shift here overlaps their Monday 09:00–10:00 shift at London."], more: 0 });
    expect(findMany.mock.calls[0][0].where).toEqual({ salonId: "karachi", isAvailable: true }); // shifts marked "Off" don't count
    // ...and only their shifts at open branches of this organization
    expect(findMany.mock.calls[1][0].where).toMatchObject({ staffId: { in: ["emma"] }, salonId: { not: "karachi" }, isAvailable: true, salon: { isActive: true, OR: expect.arrayContaining([{ id: "karachi" }]) } });
  });

  it("at a branch whose schedules the reader can't see, says only that one of theirs there overlaps (once per shift here)", async () => {
    const mine = [{ ...here[0], id: "h1" }];
    const two = [{ ...london[0], salonId: "london" }, { ...london[0], salonId: "london", startTime: "09:30", endTime: "11:00" }, { ...london[0], salonId: "paris", salon: { name: "Paris", settings: { timezone: "Europe/London" } } }];
    const describes = async (id: string): Promise<boolean> => id === "paris";
    expect(await shiftsOverlappingElsewhere(dbWith(mine, two).db, "karachi", "Europe/London", { from: FROM, describes })).toEqual({
      clashes: [
        "Emma Wilson's Monday 09:00–10:00 shift here overlaps one of their shifts at another branch.", // London: no name, day or hours
        "Emma Wilson's Monday 09:00–10:00 shift here overlaps their Monday 09:00–10:00 shift at Paris.",
      ],
      more: 0,
    });
  });

  it("still lists an overlap, in the safe version, when who may see what couldn't be checked", async () => {
    const failing = async (): Promise<boolean> => { throw new Error("down"); };
    expect((await shiftsOverlappingElsewhere(dbWith([{ ...here[0], id: "h1" }], [{ ...london[0], salonId: "london" }]).db, "karachi", "Europe/London", { from: FROM, describes: failing })).clashes).toEqual(["Emma Wilson's Monday 09:00–10:00 shift here overlaps one of their shifts at another branch."]);
  });

  it("in another timezone, says the other shift's times are in its branch's clock", async () => {
    // Karachi moved to Dubai time: Monday 09:00-10:00 is 05:00-06:00 UTC, as London's 05:00-06:00 is in winter
    const early = [{ ...london[0], startTime: "05:00", endTime: "06:00" }];
    expect(await shiftsOverlappingElsewhere(dbWith(here, early).db, "karachi", "Asia/Dubai", { from: FROM, describes: all })).toEqual({ clashes: ["Emma Wilson's Monday 09:00–10:00 shift here overlaps their Monday 05:00–06:00 shift at London (London time)."], more: 0 });
  });

  it("lists two people with the same name and hours twice, telling them apart by email (only then)", async () => {
    const twins = [{ ...here[0], staff: { ...here[0].staff, email: "emma@a.com" } }, { ...here[0], staffId: "emma2", staff: { ...here[0].staff, email: "emma.w@b.com" } }];
    const result = await shiftsOverlappingElsewhere(dbWith(twins, [london[0], { ...london[0], staffId: "emma2" }]).db, "karachi", "Europe/London", { from: FROM, describes: all });
    expect(result.clashes).toEqual([
      "Emma Wilson (emma@a.com)'s Monday 09:00–10:00 shift here overlaps their Monday 09:00–10:00 shift at London.",
      "Emma Wilson (emma.w@b.com)'s Monday 09:00–10:00 shift here overlaps their Monday 09:00–10:00 shift at London.",
    ]);
    // The same name typed with other capitals or spaces counts as the same
    const lower = [twins[0], { ...twins[1], staff: { ...twins[1].staff, firstName: "emma ", lastName: "wilson" } }];
    const both = await shiftsOverlappingElsewhere(dbWith(lower, [london[0], { ...london[0], staffId: "emma2" }]).db, "karachi", "Europe/London", { from: FROM, describes: all });
    expect(both.clashes[0]).toContain("(emma@a.com)");
    // One person alone: just the name, even with an email on file
    const alone = await shiftsOverlappingElsewhere(dbWith([twins[0]], [london[0]]).db, "karachi", "Europe/London", { from: FROM, describes: all });
    expect(alone.clashes).toEqual(["Emma Wilson's Monday 09:00–10:00 shift here overlaps their Monday 09:00–10:00 shift at London."]);
  });

  it("lists them all when asked (the Schedules page), past a hundred", async () => {
    const people = Array.from({ length: 102 }, (_, i) => ({ ...here[0], staffId: `p${i}`, staff: { firstName: `P${i}`, lastName: "Lee" } }));
    const theirs = people.map((p) => ({ ...london[0], staffId: p.staffId }));
    expect(await shiftsOverlappingElsewhere(dbWith(people, theirs).db, "karachi", "Europe/London", { from: FROM, describes: all, max: Infinity })).toMatchObject({ more: 0, clashes: expect.arrayContaining([expect.stringContaining("P101 Lee")]) });
    expect((await shiftsOverlappingElsewhere(dbWith(people, theirs).db, "karachi", "Europe/London", { from: FROM, describes: all, max: Infinity })).clashes).toHaveLength(102);
  });

  it("lists every clash up to a hundred, then says how many more, so the reply stays small", async () => {
    const people = Array.from({ length: 102 }, (_, i) => ({ ...here[0], staffId: `p${i}`, staff: { firstName: `P${i}`, lastName: "Lee" } }));
    const theirs = people.map((p) => ({ ...london[0], staffId: p.staffId }));
    const { clashes, more } = await shiftsOverlappingElsewhere(dbWith(people, theirs).db, "karachi", "Europe/London", { from: FROM, describes: all });
    expect(clashes).toHaveLength(100);
    expect(clashes[99]).toContain("P99 Lee");
    expect(more).toBe(2);
    const five = await shiftsOverlappingElsewhere(dbWith(people.slice(0, 5), theirs.slice(0, 5)).db, "karachi", "Europe/London", { from: FROM, describes: all });
    expect(five.clashes).toHaveLength(5);
    expect(five.more).toBe(0); // none left over when all fit
  });

  it("says nothing when they still happen at different times, or when no one has shifts here", async () => {
    expect(await shiftsOverlappingElsewhere(dbWith(here, london).db, "karachi", "Asia/Karachi", { from: FROM, describes: all })).toEqual({ clashes: [], more: 0 });
    const { db, findMany } = dbWith([], london);
    expect(await shiftsOverlappingElsewhere(db, "karachi", "Europe/London", { from: FROM, describes: all })).toEqual({ clashes: [], more: 0 });
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});

describe("overlapRefusal and refusalText", () => {
  const north = { conflictWith: "08:00 - 10:00 on Monday at North", at: "north" };
  it("says another branch's day and hours only to someone who may see its schedules; anyone else gets the safe version", async () => {
    const refusal = overlapRefusal("Schedule overlaps with existing shift", north);
    expect(refusal.message).toBe("Schedule overlaps with existing shift at another branch"); // the default is the safe one
    expect(await refusalText(refusal, async (id) => id === "north")).toBe("Schedule overlaps with existing shift (08:00 - 10:00 on Monday at North)");
    expect(await refusalText(refusal, async () => false)).toBe("Schedule overlaps with existing shift at another branch");
    expect(await refusalText(refusal, async () => { throw new Error("down"); })).toBe("Schedule overlaps with existing shift at another branch"); // the check failing: the safe one
  });

  it("a clash at this branch says it in full, without asking", async () => {
    const sees = vi.fn(async () => false);
    expect(await refusalText(overlapRefusal("This overlaps a shift they already have", { conflictWith: "08:00 - 10:00 on Monday at Main" }, "."), sees)).toBe("This overlaps a shift they already have (08:00 - 10:00 on Monday at Main).");
    expect(sees).not.toHaveBeenCalled();
  });
});

describe("lockStaffHours", () => {
  it("takes their shift lock, then writes their account row (a booking being saved for them holds it: one waits for the other)", async () => {
    const executeRaw = vi.fn(async () => 1);
    await lockStaffHours({ $executeRaw: executeRaw } as unknown as Prisma.TransactionClient, "emma");
    const sqls = (executeRaw.mock.calls as unknown as [TemplateStringsArray, ...unknown[]][]).map(([sql, ...vals]) => [sql.join("?"), vals]);
    expect(sqls).toEqual([
      ["SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))", ["staff-schedule", "emma"]],
      ['UPDATE users SET "updatedAt" = now() WHERE id = ?', ["emma"]],
    ]);
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";

const { db } = vi.hoisted(() => ({
  db: { schedule: { findMany: vi.fn() }, timeOff: { findMany: vi.fn() }, settings: { findFirst: vi.fn() }, user: { findUnique: vi.fn() } },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));

import { sameOrganizationAs } from "./org-scope";
import { hoursThatDay, loadStaffHours, offHoursRefusal, staffHoursRefusal, timeOffRefusal, worksCheckFor, worksDuring } from "./staff-hours";

// Karachi is UTC+5 with no DST. Thu 10 Dec 2026: 09:00 local = 04:00Z.
const TZ = "Asia/Karachi";
const at = (hhmm: string): number => Date.parse(`2026-12-10T${hhmm}:00+05:00`);
const seg = (staffId: string, from: string, to: string): { staffId: string; startMs: number; endMs: number } => ({ staffId, startMs: at(from), endMs: at(to) });
const row = (dayOfWeek: number, startTime: string, endTime: string, isAvailable = true): object => ({ staffId: "emma", dayOfWeek, startTime, endTime, isAvailable });

beforeEach((): void => {
  vi.clearAllMocks();
  db.settings.findFirst.mockResolvedValue({ timezone: TZ });
  db.user.findUnique.mockResolvedValue({ firstName: "Emma", lastName: "Wilson" });
  db.timeOff.findMany.mockResolvedValue([]);
});

describe("worksDuring", () => {
  it("doesn't limit someone with no hours set at the branch", async () => {
    db.schedule.findMany.mockResolvedValue([]);
    const hours = await loadStaffHours("main", ["emma"]);
    expect(worksDuring(hours, seg("emma", "03:00", "04:00"), TZ)).toBe(true);
  });

  it("accepts a slice inside a shift, in the salon's time, and refuses one past its end or on another day", async () => {
    db.schedule.findMany.mockResolvedValue([row(4, "09:00", "17:00")]); // Thursday
    const hours = await loadStaffHours("main", ["emma"]);
    expect(worksDuring(hours, seg("emma", "09:00", "17:00"), TZ)).toBe(true);
    expect(worksDuring(hours, seg("emma", "16:30", "17:30"), TZ)).toBe(false);
    expect(worksDuring(hours, seg("emma", "08:30", "09:30"), TZ)).toBe(false);
    expect(worksDuring(hours, { staffId: "emma", startMs: at("10:00") + 86_400_000, endMs: at("11:00") + 86_400_000 }, TZ)).toBe(false); // Friday
  });

  it("on the nights the clocks change, compares real times: 01:30 + 2 hours ends at 04:30 in spring, 02:30 in autumn", async () => {
    const NY = "America/New_York";
    const nyAt = (iso: string): number => new Date(iso).getTime();
    // Sun 14 Mar 2027: 02:00 becomes 03:00. A 01:30 start (06:30Z) for 120 minutes ends 04:30 local (08:30Z)
    db.schedule.findMany.mockResolvedValue([{ staffId: "emma", dayOfWeek: 0, startTime: "00:00", endTime: "04:00", isAvailable: true }]);
    let hours = await loadStaffHours("main", ["emma"]);
    expect(worksDuring(hours, { staffId: "emma", startMs: nyAt("2027-03-14T06:30:00Z"), endMs: nyAt("2027-03-14T08:30:00Z") }, NY)).toBe(false);
    // Sun 7 Nov 2027: 02:00 goes back to 01:00. From the first 01:00 (05:00Z), four hours ends 04:00 local (09:00Z)
    db.schedule.findMany.mockResolvedValue([{ staffId: "emma", dayOfWeek: 0, startTime: "00:00", endTime: "04:00", isAvailable: true }]);
    hours = await loadStaffHours("main", ["emma"]);
    expect(worksDuring(hours, { staffId: "emma", startMs: nyAt("2027-11-07T05:00:00Z"), endMs: nyAt("2027-11-07T09:00:00Z") }, NY)).toBe(true);
  });

  it("counts seconds: a walk-in at 16:30:45 for 30 minutes runs past a 17:00 end, but one ending right on it fits", async () => {
    db.schedule.findMany.mockResolvedValue([row(4, "09:00", "17:00")]);
    const hours = await loadStaffHours("main", ["emma"]);
    const start = at("16:30") + 45_000;
    expect(worksDuring(hours, { staffId: "emma", startMs: start, endMs: start + 30 * 60_000 }, TZ)).toBe(false);
    expect(worksDuring(hours, { staffId: "emma", startMs: start, endMs: at("17:00") }, TZ)).toBe(true);
  });

  it("treats back-to-back shifts as one, but not a gap between them", async () => {
    db.schedule.findMany.mockResolvedValue([row(4, "13:00", "17:00"), row(4, "09:00", "13:00"), row(4, "18:00", "20:00")]);
    const hours = await loadStaffHours("main", ["emma"]);
    expect(worksDuring(hours, seg("emma", "12:00", "14:00"), TZ)).toBe(true);
    expect(worksDuring(hours, seg("emma", "16:30", "18:30"), TZ)).toBe(false);
  });

  it("counts a day marked unavailable as not working, while still having hours set", async () => {
    db.schedule.findMany.mockResolvedValue([row(4, "09:00", "17:00", false)]);
    const hours = await loadStaffHours("main", ["emma"]);
    expect(worksDuring(hours, seg("emma", "10:00", "11:00"), TZ)).toBe(false);
    expect(hoursThatDay(hours, seg("emma", "10:00", "11:00"), TZ)).toBe("doesn't work on Thursdays");
  });
});

describe("refusal messages", () => {
  it("names the person and their hours that day", async () => {
    db.schedule.findMany.mockResolvedValue([row(4, "09:00", "12:30"), row(4, "14:00", "17:00")]);
    const hours = await loadStaffHours("main", ["emma"]);
    expect(await offHoursRefusal(hours, [seg("emma", "13:00", "13:30")], TZ)).toBe(
      "Emma Wilson isn't working at that time (Emma works 9:00 AM–12:30 PM and 2:00 PM–5:00 PM on Thursdays)."
    );
    expect(await offHoursRefusal(hours, [seg("emma", "10:00", "10:30")], TZ)).toBeNull();
  });

  it("checks only slices that changed, and loads nothing when none did", async () => {
    db.schedule.findMany.mockResolvedValue([row(4, "09:00", "17:00")]);
    const old = seg("emma", "18:00", "19:00"); // booked before her hours were set
    expect(await staffHoursRefusal("main", [old], [old])).toBeNull();
    expect(db.schedule.findMany).not.toHaveBeenCalled();
    expect(await staffHoursRefusal("main", [seg("emma", "18:30", "19:30")], [old])).toMatch(/^Emma Wilson isn't working at that time/);
    expect(db.schedule.findMany.mock.calls[0][0].where).toEqual({ salonId: "main", staffId: { in: ["emma"] } });
  });
});

describe("worksCheckFor", () => {
  it("loads the timezone and each person's hours once for many dates", async () => {
    db.schedule.findMany.mockResolvedValue([row(4, "09:00", "17:00")]);
    const works = worksCheckFor("main");
    expect(await works("emma", at("10:00"), at("11:00"))).toBe(true);
    expect(await works("emma", at("18:00"), at("19:00"))).toBe(false);
    expect(db.schedule.findMany).toHaveBeenCalledTimes(1);
    expect(db.settings.findFirst).toHaveBeenCalledTimes(1);
  });

  it("says why in the same words as a single booking, looking the name up once for many dates", async () => {
    db.schedule.findMany.mockResolvedValue([row(4, "09:00", "17:00")]);
    db.timeOff.findMany.mockResolvedValue([{ staffId: "emma", startDate: new Date("2026-12-17T00:00:00Z"), endDate: new Date("2026-12-17T00:00:00Z"), reason: "Holiday" }]);
    const works = worksCheckFor("main");
    const week = 7 * 86_400_000;
    expect(await works.why("emma", at("10:00"), at("11:00"))).toBeNull();
    expect(await works.why("emma", at("18:00"), at("19:00"))).toBe("Emma Wilson isn't working at that time (Emma works 9:00 AM–5:00 PM on Thursdays).");
    expect(await works.why("emma", at("10:00") + week, at("11:00") + week)).toBe("Emma Wilson is off on Thu 17 Dec (Holiday).");
    expect(db.user.findUnique).toHaveBeenCalledTimes(1);
  });
  it("reads time off back as far as the earliest time checked, reloading only when a check reaches further back", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
    try {
      const from = (): number[] => (db.timeOff.findMany.mock.calls as unknown as [{ where: { endDate: { gte: Date } } }][]).map((c) => c[0].where.endDate.gte.getTime());
      db.schedule.findMany.mockResolvedValue([]); // no hours set: only time off can say no
      const works = worksCheckFor("main");
      expect(await works("emma", Date.parse("2026-12-20T10:00:00Z"), Date.parse("2026-12-20T11:00:00Z"))).toBe(true);
      expect(from()).toEqual([Date.parse("2026-12-12T12:00:00Z")]); // two days before today
      // A past date with time off then: read back from there, so it's seen
      db.timeOff.findMany.mockResolvedValueOnce([{ staffId: "emma", startDate: new Date("2020-03-02T00:00:00Z"), endDate: new Date("2020-03-02T00:00:00Z"), reason: "Sick" }]);
      expect(await works("emma", Date.parse("2020-03-02T10:00:00Z"), Date.parse("2020-03-02T11:00:00Z"))).toBe(false);
      expect(from()[1]).toBe(Date.parse("2020-02-29T10:00:00Z"));
      // Later dates reuse what's loaded
      await works("emma", Date.parse("2026-12-21T10:00:00Z"), Date.parse("2026-12-21T11:00:00Z"));
      expect(db.timeOff.findMany).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a repeat booking's buffer run past the end of the shift: only the service itself must fit", async () => {
    db.schedule.findMany.mockResolvedValue([row(4, "09:00", "17:00")]);
    // 16:30–17:15: a 30-minute service plus a 15-minute buffer
    expect(await worksCheckFor("main", 15)("emma", at("16:30"), at("17:15"))).toBe(true);
    expect(await worksCheckFor("main", 15).why("emma", at("16:30"), at("17:15"))).toBeNull();
    // ...but the service itself running past the end is refused
    expect(await worksCheckFor("main", 15)("emma", at("16:45"), at("17:30"))).toBe(false);
    expect(await worksCheckFor("main")("emma", at("16:30"), at("17:15"))).toBe(false); // no buffer: all of it must fit
  });
});

describe("time off", () => {
  const away = (from: string, to: string, reason: string | null = "Holiday"): object => ({ staffId: "emma", startDate: new Date(`${from}T00:00:00Z`), endDate: new Date(`${to}T00:00:00Z`), reason });

  it("reopening a booking checks only time off, not weekly hours: it was already theirs", async () => {
    db.schedule.findMany.mockResolvedValue([row(4, "09:00", "12:00")]); // a 10:00-13:00 booking now runs past her hours
    expect(await timeOffRefusal("main", [seg("emma", "10:00", "13:00")])).toBeNull();
    db.timeOff.findMany.mockResolvedValue([away("2026-12-10", "2026-12-10")]);
    expect(await timeOffRefusal("main", [seg("emma", "10:00", "13:00")])).toBe("Emma Wilson is off on Thu 10 Dec (Holiday).");
    expect(await timeOffRefusal("main", [])).toBeNull();
  });

  it("an edit of an older booking loads time off from that day, not only from today", async () => {
    db.schedule.findMany.mockResolvedValue([]);
    const longAgo = Date.parse("2020-03-02T10:00:00Z");
    await staffHoursRefusal("main", [{ staffId: "emma", startMs: longAgo, endMs: longAgo + 3_600_000 }]);
    expect(db.timeOff.findMany.mock.calls[0][0].where.endDate.gte.getTime()).toBe(longAgo - 2 * 86_400_000);
  });

  it("blocks whole days off in the salon's calendar, even for someone with no weekly hours, and names the day", async () => {
    db.schedule.findMany.mockResolvedValue([]);
    db.timeOff.findMany.mockResolvedValue([away("2026-12-10", "2026-12-11")]);
    const hours = await loadStaffHours("main", ["emma"]);
    expect(worksDuring(hours, seg("emma", "10:00", "11:00"), TZ)).toBe(false); // Thu 10 Dec
    expect(worksDuring(hours, { staffId: "emma", startMs: at("10:00") + 2 * 86_400_000, endMs: at("11:00") + 2 * 86_400_000 }, TZ)).toBe(true); // Sat 12
    // 00:30 on Thu 10 Dec in Karachi is still 9 Dec in UTC: it's the salon's day that counts
    expect(worksDuring(hours, seg("emma", "00:30", "01:00"), TZ)).toBe(false);
    expect(await offHoursRefusal(hours, [seg("emma", "10:00", "11:00")], TZ)).toBe("Emma Wilson is off on Thu 10 Dec (Holiday).");
    // A late booking on Wed 9 Dec that runs past midnight into her day off is refused too, naming that day
    const lateWed = { staffId: "emma", startMs: at("23:00") - 86_400_000, endMs: at("01:00") };
    expect(worksDuring(hours, lateWed, TZ)).toBe(false);
    expect(await offHoursRefusal(hours, [lateWed], TZ)).toBe("Emma Wilson is off on Thu 10 Dec (Holiday).");
    expect(db.timeOff.findMany.mock.calls[0][0].where.staffId).toEqual({ in: ["emma"] });
    // Time off recorded at any branch of this organization counts, and only this organization's
    expect(db.timeOff.findMany.mock.calls[0][0].where.salon).toEqual(sameOrganizationAs("main"));
  });

  it("says just the day when no reason was given", async () => {
    db.schedule.findMany.mockResolvedValue([row(4, "09:00", "17:00")]);
    db.timeOff.findMany.mockResolvedValue([away("2026-12-10", "2026-12-10", null)]);
    const hours = await loadStaffHours("main", ["emma"]);
    expect(await offHoursRefusal(hours, [seg("emma", "10:00", "11:00")], TZ)).toBe("Emma Wilson is off on Thu 10 Dec.");
  });
});

describe("sameOrganizationAs", () => {
  it("matches the salon itself, its branches, its main salon, and that main salon's other branches", () => {
    expect(sameOrganizationAs("north")).toEqual({
      OR: [{ id: "north" }, { parentSalonId: "north" }, { branches: { some: { id: "north" } } }, { parentSalon: { branches: { some: { id: "north" } } } }],
    });
  });
});

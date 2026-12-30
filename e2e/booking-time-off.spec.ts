import { test, expect } from "@playwright/test";
import { config as loadEnv } from "dotenv";
import { PrismaClient } from "@prisma/client";
import { login, futureWeekdayNoonUtc, clickUntil } from "./helpers";
import { formatInTz } from "../lib/utils/timezone";

// Live end-to-end test: someone on time off can't be booked that day, and the form says who and when (not
// why: the reason shows only to those who may see staff time off). Once the time off is removed, that refusal goes away. Needs the dev server on :3001 and
// a seeded database (`npm run db:seed`).

loadEnv();
const prisma = new PrismaClient();

let bookDay: Date;
let tz = "UTC";
let inHours = "11:00"; // a time inside opening hours, read from the salon's settings
let inHoursAlt = "11:30";
let ownerSalonIds: string[] = [];
let timeOffId: string | null = null;

test.beforeAll(async () => {
  const seed = await prisma.appointment.findFirst({
    where: { salon: { userSalons: { some: { user: { email: "owner@aesthetech.com" }, isActive: true } } } },
    select: { salonId: true },
  });
  if (!seed) throw new Error("No seeded data for the owner's salon — run `npm run db:seed` first.");
  // The branch sign-in lands on (the owner's last-used one) is the one the booking page shows: read its settings
  const owner = await prisma.user.findUnique({ where: { email: "owner@aesthetech.com" }, select: { salonId: true } });
  const settings = await prisma.settings.findFirst({ where: { salonId: owner?.salonId ?? seed.salonId }, select: { timezone: true, businessHoursStart: true } });
  tz = settings?.timezone ?? "UTC";
  // An hour, and an hour and a half, after opening
  const [h, m] = (settings?.businessHoursStart ?? "09:00").split(":").map(Number);
  const at = (mins: number): string => `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
  inHours = at(h * 60 + m + 60);
  inHoursAlt = at(h * 60 + m + 90);
  // Every branch the owner works at: the staff member picked below is looked up only among these
  ownerSalonIds = (await prisma.userSalon.findMany({ where: { user: { email: "owner@aesthetech.com" }, isActive: true }, select: { salonId: true } })).map((m) => m.salonId);
  bookDay = futureWeekdayNoonUtc(tz);
});

test.afterAll(async () => {
  if (timeOffId) {
    await prisma.timeOff.delete({ where: { id: timeOffId } }).catch((e) => console.error(`Cleanup failed to delete time off ${timeOffId}:`, e));
  }
  await prisma.$disconnect();
});

test.describe("Booking — time off", () => {
  test("refuses someone on time off that day, says who and when, and stops once the time off is gone", async ({ page }) => {
    await login(page);
    await page.goto(`/dashboard/appointments/new?startTime=${encodeURIComponent(bookDay.toISOString())}`, { waitUntil: "domcontentloaded" });
    await expect(page.getByText("Search or add a client")).toBeVisible();

    // Client, service, then the first staff member offered
    const combobox = page.getByRole("combobox").first();
    const search = page.getByPlaceholder(/Search by name or phone/i);
    await clickUntil(combobox, () => expect(search).toBeVisible({ timeout: 1_000 }));
    await search.fill("Jennifer");
    await page.getByRole("option", { name: /Jennifer/ }).first().click();
    await page.getByText("Select a service").click();
    await page.getByRole("option").first().click();
    await expect(page.getByRole("listbox")).toHaveCount(0); // the service list has closed
    await page.getByText("Select staff").click();
    const staffOption = page.getByRole("option").first();
    const staffName = (await staffOption.innerText()).split("\n")[0].trim();
    await staffOption.click();

    // Give that person the booking day off (time off counts at every branch, so where it's recorded doesn't matter)
    const [firstName, ...rest] = staffName.split(/\s+/);
    const matches = await prisma.user.findMany({
      where: { firstName, lastName: rest.join(" "), userSalons: { some: { salonId: { in: ownerSalonIds }, isActive: true } } },
      select: { id: true, userSalons: { where: { salonId: { in: ownerSalonIds }, isActive: true }, select: { salonId: true } } },
    });
    if (matches.length !== 1) throw new Error(`Expected one staff member named "${staffName}" at the owner's branches, found ${matches.length}.`);
    const person = matches[0];
    const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(bookDay); // salon-calendar day
    const created = await prisma.timeOff.create({
      data: { salonId: person.userSalons[0].salonId, staffId: person.id, startDate: new Date(`${dayKey}T00:00:00Z`), endDate: new Date(`${dayKey}T00:00:00Z`), reason: "E2E holiday" },
      select: { id: true },
    });
    timeOffId = created.id;

    // A time inside opening hours is refused, naming the person and the day, but not the reason
    await page.locator("#custom-time-toggle").click();
    const timeInput = page.getByLabel("Custom start time");
    await timeInput.fill(inHours);
    await expect(page.getByText(`${staffName} is off on ${formatInTz(bookDay, "EEE d MMM", tz)}.`).first()).toBeVisible(); // that day, in the salon's timezone
    await expect(page.getByText(/E2E holiday/)).toHaveCount(0);
    await expect(page.getByText(/This time is available/i)).toHaveCount(0);

    // Remove the time off and check again: the same time is now free
    await prisma.timeOff.delete({ where: { id: created.id } });
    timeOffId = null;
    await timeInput.fill(inHoursAlt);
    await timeInput.fill(inHours);
    // Wait for the new check's answer (whatever it is: other hours or bookings that person has don't matter
    // here), then make sure it isn't the time-off refusal
    await expect(page.getByText(/This time is available|Pick another time|overlaps another booking|already passed|Outside business hours/i).first()).toBeVisible();
    await expect(page.getByText(/is off on/)).toHaveCount(0);
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";

// A series' calendar file names whoever has each date: one given to someone else on its own shows under them.
const { mockFind, mockSeries, mockMany } = vi.hoisted(() => ({ mockFind: vi.fn(), mockSeries: vi.fn(() => "SERIES"), mockMany: vi.fn(() => "DATES") }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => ({ user: { id: "me", salonRole: "admin", salonRoleId: "r1", salonId: "main" } })) }));
vi.mock("@/lib/prisma", () => ({ prisma: { recurringAppointmentSeries: { findFirst: (...a: unknown[]): unknown => mockFind(...a) } } }));
const { mockSees } = vi.hoisted(() => ({ mockSees: vi.fn(async (): Promise<boolean> => true) }));
vi.mock("@/lib/appointment-visibility", () => ({ seesAppointmentsAt: (...a: unknown[]): unknown => mockSees(...(a as [])) }));
vi.mock("@/lib/utils/ical", () => ({ generateSeriesIcal: (...a: unknown[]): unknown => mockSeries(...(a as [])), generateMultipleAppointmentsIcal: (...a: unknown[]): unknown => mockMany(...(a as [])) }));
vi.mock("next/server", () => ({
  NextResponse: class { constructor(public body: unknown, public init: unknown) {} static json(body: unknown, init: unknown): object { return { body, init }; } },
}));

import { GET } from "./route";

const emma = { firstName: "Emma", lastName: "Wilson" }, liam = { firstName: "Liam", lastName: "Brown" };
const date = (id: string, staffId: string, staff: object): object => ({ id, startTime: new Date("2027-01-05T10:00:00Z"), endTime: new Date("2027-01-05T10:30:00Z"), notes: null, status: "SCHEDULED", services: [{ staffId, staff }] });
const series = (...appointments: object[]): object => ({ id: "s1", staffId: "emma", pattern: "WEEKLY", service: { name: "Cut", duration: 30 }, staff: emma, client: { firstName: "Maria", lastName: "Garcia", email: null }, appointments });
const get = (type?: string): Promise<unknown> => GET({ nextUrl: { searchParams: new URLSearchParams(type ? { type } : {}) } } as never, { params: Promise.resolve({ id: "s1" }) });

beforeEach((): void => {
  vi.clearAllMocks();
});

describe("exporting a repeat booking to a calendar", () => {
  it("is one repeating event when every date is still the series' person's", async () => {
    mockFind.mockResolvedValue(series(date("a1", "emma", emma), date("a2", "emma", emma)));
    await get();
    expect(mockSeries).toHaveBeenCalledTimes(1);
    expect(mockMany).not.toHaveBeenCalled();
  });

  it("is the dates one by one, each under whoever has it, once one was given to someone else", async () => {
    mockFind.mockResolvedValue(series(date("a1", "emma", emma), date("a2", "liam", liam)));
    await get();
    expect(mockSeries).not.toHaveBeenCalled();
    const [dates] = mockMany.mock.calls[0] as unknown as [{ id: string; staff: object; services?: unknown }[]];
    expect(dates.map((d) => [d.id, d.staff])).toEqual([["a1", emma], ["a2", liam]]);
    expect(dates[0].services).toBeUndefined();
  });

  it("is refused without permission to see appointments here, or with Appointments switched off here", async () => {
    mockSees.mockResolvedValueOnce(false);
    expect(await get()).toEqual({ body: { error: "Forbidden" }, init: { status: 403 } });
    expect(mockSees).toHaveBeenCalledWith("main", "r1", false, "me");
    expect(mockFind).not.toHaveBeenCalled();
  });

  it("names whoever has each date when asked for the dates one by one", async () => {
    mockFind.mockResolvedValue(series(date("a2", "liam", liam)));
    await get("appointments");
    expect((mockMany.mock.calls[0] as unknown as [{ staff: object }[]])[0][0].staff).toEqual(liam);
  });
});

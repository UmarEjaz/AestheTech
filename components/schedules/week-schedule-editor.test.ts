// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { dayProblems, shiftsFromWeek, useWeekEditor, weekFromShifts, type SavedShift } from "./week-schedule-editor";

const shift = (dayOfWeek: number, startTime: string, endTime: string, isAvailable = true): SavedShift => ({ dayOfWeek, startTime, endTime, shiftType: "REGULAR", isAvailable });

describe("the week editor", () => {
  it("shows working days with their shifts in order, leaves out days marked off, and saves the same back", () => {
    const week = weekFromShifts([shift(1, "13:00", "17:00"), shift(1, "09:00", "12:00"), shift(2, "09:00", "17:00", false)]);
    expect(week[1]).toEqual({ enabled: true, shifts: [{ startTime: "09:00", endTime: "12:00", shiftType: "REGULAR" }, { startTime: "13:00", endTime: "17:00", shiftType: "REGULAR" }] });
    expect(week[2].enabled).toBe(false);
    expect(shiftsFromWeek(week)).toEqual([shift(1, "09:00", "12:00"), shift(1, "13:00", "17:00")]);
  });

  it("flags an empty time, an end before its start, and overlapping shifts", () => {
    const week = weekFromShifts([shift(1, "10:00", "09:00"), shift(2, "09:00", "13:00"), shift(2, "12:00", "17:00"), shift(3, "09:00", "17:00")]);
    expect(dayProblems(week).slice(0, 4)).toEqual([null, "End time must be after start time", "Shifts overlap", null]);
    expect(dayProblems(weekFromShifts([shift(1, "", "17:00")]))[1]).toBe("Enter a start and end time");
  });

  it("adds, relabels, removes and copies shifts", () => {
    const { result } = renderHook(() => useWeekEditor([shift(1, "09:00", "17:00")]));
    act(() => result.current.addShift(1));
    expect(result.current.week[1].shifts.map((s) => s.shiftType)).toEqual(["SPLIT", "SPLIT"]);
    act(() => result.current.removeShift(1, 1));
    expect(result.current.week[1].shifts.map((s) => s.shiftType)).toEqual(["REGULAR"]);
    act(() => result.current.updateShift(1, 0, { endTime: "15:00" }));
    act(() => result.current.applyMondayToWeekdays());
    expect(result.current.week.slice(1, 6).every((d) => d.enabled && d.shifts[0].endTime === "15:00")).toBe(true);
    expect(result.current.week[6].enabled).toBe(false);
    act(() => result.current.removeShift(1, 0));
    expect(result.current.week[1].enabled).toBe(false); // the last shift gone: a day off
    act(() => result.current.setDayEnabled(0, true));
    expect(result.current.week[0]).toEqual({ enabled: true, shifts: [{ startTime: "09:00", endTime: "17:00", shiftType: "REGULAR" }] });
  });
});

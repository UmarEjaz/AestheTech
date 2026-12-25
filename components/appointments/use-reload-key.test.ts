// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { AWAY_MS, useReloadKey } from "./use-reload-key";

const setVisibility = (state: "visible" | "hidden"): void => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
};

describe("useReloadKey", () => {
  afterEach(() => {
    setVisibility("visible");
    vi.useRealTimers();
  });

  it("goes up when you come back to the tab after a while away, not when you leave it or only glance away", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-05T10:00:00Z"));
    const { result } = renderHook(() => useReloadKey());
    expect(result.current[0]).toBe(0);
    act(() => setVisibility("hidden"));
    expect(result.current[0]).toBe(0);
    vi.setSystemTime(Date.now() + 5_000);
    act(() => setVisibility("visible")); // a quick glance at another tab
    expect(result.current[0]).toBe(0);
    act(() => setVisibility("hidden"));
    vi.setSystemTime(Date.now() + AWAY_MS);
    act(() => setVisibility("visible"));
    expect(result.current[0]).toBe(1);
    expect(result.current[2]()).toBe(true); // that one reloads quietly
    expect(result.current[2]()).toBe(false); // ...once
  });

  it("can still be bumped by hand (Try again, after a drag), and stops listening once gone", () => {
    const { result, unmount } = renderHook(() => useReloadKey());
    act(() => result.current[1]((k) => k + 1));
    expect(result.current[0]).toBe(1);
    expect(result.current[2]()).toBe(false); // asked for, so it shows loading
    const removed = vi.spyOn(document, "removeEventListener");
    unmount();
    expect(removed).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
  });
});

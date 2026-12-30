"use client";

import type { KeyboardEvent, ReactElement } from "react";
import { cn } from "@/lib/utils";

interface Side {
  label: string;
  hint?: string;
}

/**
 * A switch between two named choices, with a label either side (like Walk-in / Appointment on the booking
 * form). Announced as a radio group: the two labels are the real controls; the track in the middle is a
 * mouse convenience that flips it. Like any radio group it's one Tab stop (the picked side), and the arrow keys
 * switch sides.
 */
export function TwoWayToggle({ label, left, right, value, onChange }: { label: string; left: Side; right: Side; value: "left" | "right"; onChange: (v: "left" | "right") => void }): ReactElement {
  const side = (v: "left" | "right", s: Side, align: string): ReactElement => (
    <button
      type="button"
      role="radio"
      aria-checked={value === v}
      tabIndex={value === v ? 0 : -1}
      data-side={v}
      onClick={() => onChange(v)}
      className={cn("rounded text-sm font-bold leading-tight transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2", align, value === v ? "text-primary" : "text-muted-foreground")}
    >
      {s.label}
      {s.hint && <span className="block text-[11px] font-medium">{s.hint}</span>}
    </button>
  );
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const next = value === "left" ? "right" : "left"; // two options: every arrow moves to the other one
    onChange(next);
    e.currentTarget.querySelector<HTMLButtonElement>(`[data-side="${next}"]`)?.focus();
  };
  return (
    <div role="radiogroup" aria-label={label} className="flex shrink-0 items-center gap-3" onKeyDown={onKeyDown}>
      {side("left", left, "text-right")}
      <button type="button" tabIndex={-1} aria-hidden="true" onClick={() => onChange(value === "left" ? "right" : "left")} className="relative h-6 w-11 shrink-0 rounded-full bg-primary">
        <span className={cn("absolute top-0.5 h-5 w-5 rounded-full bg-background shadow transition-all", value === "left" ? "left-0.5" : "left-[22px]")} />
      </button>
      {side("right", right, "text-left")}
    </div>
  );
}

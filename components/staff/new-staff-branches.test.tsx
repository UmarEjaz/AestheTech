// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { useState, type ReactElement } from "react";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { NewStaffBranches, type NewStaffBranch } from "./new-staff-branches";
import type { StaffBranchRow } from "@/lib/actions/staff-transfer";

const roles = [{ id: "r_admin", name: "Admin", slug: "admin" }, { id: "r_staff", name: "Staff", slug: "staff" }];
const row = (salonId: string, name: string): StaffBranchRow => ({ salonId, name, isMain: false, isCurrent: false, membership: null, canEdit: true, bookingOnly: false, roles });
const rows = [row("north", "North"), row("south", "South")];

/** The form holds the picked branches; this stands in for it and reports each change. */
function Harness({ onChange }: { onChange: (v: NewStaffBranch[]) => void }): ReactElement {
  const [value, setValue] = useState<NewStaffBranch[]>([]);
  return <NewStaffBranches rows={rows} value={value} onChange={(v) => (setValue(v), onChange(v))} />;
}
const card = (name: string): HTMLElement => screen.getByText(name).closest("div.rounded-lg") as HTMLElement;

describe("NewStaffBranches", () => {
  it("ticking a branch adds it with Staff and bookings on; its own switch changes only that branch", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.click(within(card("North")).getByRole("checkbox"));
    expect(onChange).toHaveBeenLastCalledWith([{ salonId: "north", roleId: "r_staff", isServiceProvider: true }]);
    fireEvent.click(within(card("North")).getByRole("switch"));
    expect(onChange).toHaveBeenLastCalledWith([{ salonId: "north", roleId: "r_staff", isServiceProvider: false }]);
    fireEvent.click(within(card("South")).getByRole("checkbox"));
    expect(onChange.mock.lastCall?.[0]).toHaveLength(2);
  });

  it("unticking takes the branch back out", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.click(within(card("South")).getByRole("checkbox"));
    fireEvent.click(within(card("South")).getByRole("checkbox"));
    expect(onChange).toHaveBeenLastCalledWith([]);
    expect(within(card("South")).queryByRole("switch")).toBeNull();
  });

  it("shows nothing when there's no other branch they can be added to", () => {
    const { container } = render(<NewStaffBranches rows={[]} value={[]} onChange={vi.fn()} />);
    expect(container.innerHTML).toBe("");
  });
});

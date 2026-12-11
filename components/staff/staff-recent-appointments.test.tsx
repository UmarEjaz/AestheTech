// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const mockGet = vi.fn();
const mockRefresh = vi.fn();
const modalProps = vi.fn();
vi.mock("@/lib/actions/appointment", () => ({ getAppointment: (...a: unknown[]) => mockGet(...a) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mockRefresh }) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/components/appointments/appointment-detail-modal", () => ({
  AppointmentDetailModal: (props: { onDataChange: () => void; appointment: { id: string; status: string } }): React.ReactElement => {
    modalProps(props);
    return <button onClick={props.onDataChange}>changed {props.appointment.status}</button>;
  },
}));

import { StaffRecentAppointments } from "./staff-recent-appointments";

const row = { id: "a1", startTime: new Date("2026-12-12T13:00:00Z"), endTime: new Date("2026-12-12T13:45:00Z"), status: "SCHEDULED", client: { firstName: "Maria", lastName: "Garcia", isWalkIn: false }, services: [{ service: { name: "Blowout" } }] };

beforeEach((): void => {
  vi.clearAllMocks();
});

describe("StaffRecentAppointments", () => {
  it("opens the same drawer as the calendar, with what you may do, and shows changes made there", async () => {
    mockGet.mockResolvedValueOnce({ success: true, data: { id: "a1", status: "SCHEDULED" } }).mockResolvedValueOnce({ success: true, data: { id: "a1", status: "CONFIRMED" } });
    render(<StaffRecentAppointments appointments={[row]} timezone="UTC" currencyCode="USD" permissions={{ canUpdate: true, canCancel: true, canDelete: false }} />);
    fireEvent.click(screen.getByRole("button", { name: "Open appointment details" }));
    fireEvent.click(await screen.findByRole("button", { name: "changed SCHEDULED" }));
    expect(modalProps).toHaveBeenCalledWith(expect.objectContaining({ canUpdate: true, canCancel: true, canDelete: false }));
    expect(modalProps.mock.calls[0][0].readOnly).toBeUndefined();
    expect(await screen.findByRole("button", { name: "changed CONFIRMED" })).toBeTruthy();
    expect(mockRefresh).toHaveBeenCalled();
  });

  it("closes the drawer when the appointment is gone", async () => {
    mockGet.mockResolvedValueOnce({ success: true, data: { id: "a1", status: "SCHEDULED" } }).mockResolvedValueOnce({ success: false, error: "Appointment not found" });
    render(<StaffRecentAppointments appointments={[row]} timezone="UTC" currencyCode="USD" permissions={{ canUpdate: true, canCancel: true, canDelete: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Open appointment details" }));
    fireEvent.click(await screen.findByRole("button", { name: "changed SCHEDULED" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /changed/ })).toBeNull());
  });
});

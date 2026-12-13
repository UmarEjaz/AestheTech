"use client";

import { useRef, useState, type ReactElement } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { formatInTz } from "@/lib/utils/timezone";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { AppointmentDetailModal } from "@/components/appointments/appointment-detail-modal";
import { getAppointment, type AppointmentListItem } from "@/lib/actions/appointment";
import { APPOINTMENT_NOT_FOUND, orOffline } from "@/lib/types";

// Limited shape carried in the staff-detail page (see UserDetail.appointments).
type Row = {
  id: string;
  startTime: Date;
  endTime: Date;
  status: string;
  client: { firstName: string; lastName: string | null; isWalkIn: boolean };
  services: { service: { name: string } }[];
};

const STATUS_COLORS: Record<string, string> = {
  SCHEDULED: "bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-200",
  CONFIRMED: "bg-violet-100 text-violet-800 dark:bg-violet-900/30 dark:text-violet-200",
  IN_PROGRESS: "bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-200",
  COMPLETED: "bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-200",
  CANCELLED: "bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-200",
  NO_SHOW: "bg-orange-100 text-orange-800 dark:bg-orange-900/30 dark:text-orange-200",
};

/** What the viewer may do to an appointment at this branch (the same choices as on the calendar). */
export interface AppointmentPermissions {
  canUpdate: boolean;
  canCancel: boolean;
  canDelete: boolean;
}

/**
 * Recent-appointments table on a staff profile (this branch only). Rows open the same appointment drawer as the
 * calendar, with whatever the viewer is allowed to do there: edit, confirm, check out, cancel and so on.
 */
export function StaffRecentAppointments({
  appointments,
  timezone,
  currencyCode,
  permissions,
}: {
  appointments: Row[];
  timezone: string;
  currencyCode: string;
  permissions: AppointmentPermissions;
}): ReactElement {
  const router = useRouter();
  const [selected, setSelectedState] = useState<AppointmentListItem | null>(null);
  // The appointment open in the drawer right now, so a reload that finishes after it's closed doesn't reopen it.
  // Noted at the same moment it's shown (not a moment later), so a quick click on the drawer is never ignored
  const openId = useRef<string | null>(null);
  const setSelected = (appointment: AppointmentListItem | null): void => {
    openId.current = appointment?.id ?? null;
    setSelectedState(appointment);
  };
  const [loadingId, setLoadingId] = useState<string | null>(null);

  // After a change in the drawer: refresh the table, and show the appointment as it is now. Close only if it's
  // gone; if it couldn't be read (connection, server), keep it open and say so
  const reload = async (): Promise<void> => {
    router.refresh();
    if (!selected) return;
    const id = selected.id;
    const result = await orOffline(getAppointment(id));
    if (openId.current !== id) return;
    if (result.success) setSelected(result.data);
    else if (result.error === APPOINTMENT_NOT_FOUND) setSelected(null);
    else toast.error("The change was saved, but this window might still show outdated details. Close and reopen it to see the latest changes.");
  };

  const openAppointment = async (id: string): Promise<void> => {
    if (loadingId) return;
    setLoadingId(id);
    try {
      const result = await getAppointment(id);
      if (result.success) {
        setSelected(result.data);
      } else {
        toast.error(result.error || "Couldn't load this appointment");
      }
    } catch {
      // A transport/runtime rejection must still clear loading, or every row stays blocked.
      toast.error("Couldn't load this appointment");
    } finally {
      setLoadingId(null);
    }
  };

  return (
    <>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Date &amp; Time</TableHead>
            <TableHead>Client</TableHead>
            <TableHead>Service</TableHead>
            <TableHead>Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {appointments.length === 0 ? (
            <TableRow>
              <TableCell colSpan={4} className="py-8 text-center text-muted-foreground">
                No appointments yet
              </TableCell>
            </TableRow>
          ) : (
            appointments.map((appointment) => (
              <TableRow
                key={appointment.id}
                role="button"
                tabIndex={0}
                aria-label="Open appointment details"
                className="cursor-pointer hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                onClick={() => openAppointment(appointment.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    openAppointment(appointment.id);
                  }
                }}
              >
                <TableCell>
                  <div>
                    <p className="font-medium">
                      {formatInTz(appointment.startTime, "MMM d, yyyy", timezone)}
                    </p>
                    <p className="text-sm text-muted-foreground">
                      {formatInTz(appointment.startTime, "h:mm a", timezone)} -{" "}
                      {formatInTz(appointment.endTime, "h:mm a", timezone)}
                    </p>
                  </div>
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-2">
                    {appointment.client.firstName} {appointment.client.lastName}
                    {appointment.client.isWalkIn && (
                      <Badge variant="outline" className="text-xs">
                        Walk-in
                      </Badge>
                    )}
                  </div>
                </TableCell>
                <TableCell>
                  {(appointment.services[0]?.service.name ?? "") +
                    (appointment.services.length > 1 ? ` +${appointment.services.length - 1}` : "")}
                  {loadingId === appointment.id && " …"}
                </TableCell>
                <TableCell>
                  <Badge className={STATUS_COLORS[appointment.status] || "bg-gray-100"}>
                    {appointment.status.toLowerCase().replace("_", " ")}
                  </Badge>
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>

      {selected && (
        <AppointmentDetailModal
          appointment={selected}
          isOpen={!!selected}
          onClose={() => setSelected(null)}
          onDataChange={reload}
          {...permissions}
          timezone={timezone}
          currencyCode={currencyCode}
        />
      )}
    </>
  );
}

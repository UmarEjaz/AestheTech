import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { generateSeriesIcal, generateMultipleAppointmentsIcal } from "@/lib/utils/ical";
import { RecurrencePattern, RecurrenceEndType } from "@prisma/client";
import { seesAppointmentsAt } from "@/lib/appointment-visibility";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  try {
    const session = await auth();
    if (!session?.user) {
      return NextResponse.json({ error: "You don't have permission to do this." }, { status: 401 });
    }

    const isSuperAdmin = session.user.isSuperAdmin === true;
    if (!session.user.salonRole && !isSuperAdmin) {
      return NextResponse.json({ error: "You don't have permission to do this." }, { status: 401 });
    }
    const roleId = session.user.salonRoleId ?? null;
    const salonId = session.user.salonId;
    if (!salonId) {
      return NextResponse.json({ error: "No salon context" }, { status: 400 });
    }
    if (!(await seesAppointmentsAt(salonId, roleId, isSuperAdmin, session.user.id))) { // with Appointments switched on here, as on its page
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const { id: seriesId } = await params;
    const searchParams = request.nextUrl.searchParams;
    const exportType = searchParams.get("type") || "series"; // "series" or "appointments"

    // Fetch the recurring series with all related data
    const series = await prisma.recurringAppointmentSeries.findFirst({
      where: { id: seriesId, salonId },
      include: {
        service: { select: { name: true, duration: true } },
        staff: { select: { firstName: true, lastName: true } },
        client: { select: { firstName: true, lastName: true, email: true } },
        appointments: {
          where: {
            status: { not: "CANCELLED" },
          },
          orderBy: { startTime: "asc" },
          select: {
            id: true,
            startTime: true,
            endTime: true,
            notes: true,
            status: true,
            services: { orderBy: { order: "asc" }, take: 1, select: { staffId: true, staff: { select: { firstName: true, lastName: true } } } }, // who has it now
          },
        },
      },
    });

    if (!series) {
      return NextResponse.json({ error: "Series not found" }, { status: 404 });
    }

    let icalContent: string;
    let filename: string;

    // A date given to someone else (reassigned on its own) can't be one repeating event under the series' person, so
    // the dates are exported one by one, each under whoever has it
    const reassigned = series.appointments.some((apt) => apt.services[0] && apt.services[0].staffId !== series.staffId);
    if (exportType === "appointments" || reassigned) {
      // Export each appointment as a separate event
      const appointmentsWithFullData = series.appointments.map(({ services, ...apt }) => ({
        ...apt,
        service: series.service,
        staff: services[0]?.staff ?? series.staff,
        client: series.client,
      }));

      icalContent = generateMultipleAppointmentsIcal(
        appointmentsWithFullData,
        `${series.service.name} - ${series.client.firstName} ${series.client.lastName}`
      );
      filename = `appointments-${series.client.firstName.toLowerCase()}-${series.service.name.toLowerCase().replace(/\s+/g, "-")}.ics`;
    } else {
      // Export as a recurring series
      icalContent = generateSeriesIcal({
        id: series.id,
        pattern: series.pattern as RecurrencePattern,
        customWeeks: series.customWeeks,
        dayOfWeek: series.dayOfWeek,
        specificDays: series.specificDays,
        nthWeek: series.nthWeek,
        timeOfDay: series.timeOfDay,
        endType: series.endType as RecurrenceEndType,
        endAfterCount: series.endAfterCount,
        endByDate: series.endByDate,
        service: series.service,
        staff: series.staff,
        client: series.client,
        notes: series.notes,
        appointments: series.appointments,
      });
      filename = `recurring-${series.client.firstName.toLowerCase()}-${series.service.name.toLowerCase().replace(/\s+/g, "-")}.ics`;
    }

    if (!icalContent) {
      return NextResponse.json(
        { error: "No upcoming appointments to export" },
        { status: 400 }
      );
    }

    // Return the iCal file
    return new NextResponse(icalContent, {
      headers: {
        "Content-Type": "text/calendar; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  } catch (error) {
    console.error("Error generating iCal:", error);
    return NextResponse.json(
      { error: "Failed to generate calendar file" },
      { status: 500 }
    );
  }
}

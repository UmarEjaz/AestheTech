import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { generateAppointmentIcal } from "@/lib/utils/ical";
import { seesAppointmentsAt } from "@/lib/appointment-visibility";

export async function GET(
  _request: NextRequest,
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

    const { id: appointmentId } = await params;

    // Fetch the appointment with all related data
    const appointment = await prisma.appointment.findFirst({
      where: { id: appointmentId, salonId },
      include: {
        services: {
          orderBy: { order: "asc" },
          select: {
            duration: true,
            service: { select: { name: true } },
            staff: { select: { firstName: true, lastName: true } },
          },
        },
        client: { select: { firstName: true, lastName: true, email: true } },
      },
    });

    if (!appointment) {
      return NextResponse.json({ error: "Appointment not found" }, { status: 404 });
    }

    const icalContent = generateAppointmentIcal({
      id: appointment.id,
      startTime: appointment.startTime,
      endTime: appointment.endTime,
      service: {
        name: appointment.services.map((s) => s.service.name).join(", "),
      },
      staff: appointment.services[0].staff,
      client: appointment.client,
      notes: appointment.notes,
      status: appointment.status,
    });

    const filename = `appointment-${appointment.client.firstName.toLowerCase()}-${new Date(appointment.startTime).toISOString().split("T")[0]}.ics`;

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

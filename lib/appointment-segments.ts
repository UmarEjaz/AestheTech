import type { Prisma } from "@prisma/client";
import { sameOrganizationAs } from "@/lib/org-scope";

// Per-service time slices ("segments") of appointments, and the double-booking check built on them. Shared by
// the appointment actions and reassigning bookings from a staff profile, so both judge "busy" the same way.

// A service segment: one provider is busy for a specific slice of the appointment.
export type Segment = { staffId: string; startMs: number; endMs: number };

// Compute per-service segments from ORDERED (staffId, duration) lines starting at startMs.
// Service i occupies [start + Σd[0..i-1], + d[i]) — so each provider is only busy for the slice
// they actually work, not the whole appointment.
export function computeSegments(startMs: number, lines: { staffId: string; duration: number }[]): Segment[] {
  const segs: Segment[] = [];
  let offsetMs = 0;
  for (const line of lines) {
    const s = startMs + offsetMs;
    const e = s + line.duration * 60_000;
    segs.push({ staffId: line.staffId, startMs: s, endMs: e });
    offsetMs += line.duration * 60_000;
  }
  return segs;
}

/**
 * Each part's busy time: its service, stretched to its stored busy window's end when that's later (a repeat
 * booking's buffer, which the database's double-booking rule also counts).
 */
export function busySegments(startMs: number, lines: { staffId: string; duration: number; segmentEnd?: Date | null }[]): Segment[] {
  return computeSegments(startMs, lines).map((s, i) => ({ ...s, endMs: Math.max(s.endMs, lines[i].segmentEnd?.getTime() ?? 0) }));
}

// True if any provider in `segments` is already booked during their slice by another appointment.
// Each provider is checked ONLY for the time they actually work, compared against the other
// appointments' per-service segments — so multi-provider bookings never over-reserve, and no
// secondary provider is missed (which single-provider checks used to allow).
// `db` may be the base client or a transaction client — booking paths run this INSIDE a
// serializable transaction (with the write) so the check and write can't interleave.
// Bookings at every branch of `salonId`'s organization count: a person can work at more than one, and is busy
// at all of them (the same reach as the database's no_provider_overlap rule, within the organization).
export async function hasSegmentConflict(
  db: Prisma.TransactionClient,
  salonId: string,
  segments: Segment[],
  excludeId?: string
): Promise<boolean> {
  if (segments.length === 0) return false;
  const staffIds = Array.from(new Set(segments.map((s) => s.staffId)));
  const windowStart = Math.min(...segments.map((s) => s.startMs));
  const windowEnd = Math.max(...segments.map((s) => s.endMs));

  const candidates = await db.appointment.findMany({
    where: {
      salon: sameOrganizationAs(salonId),
      id: excludeId ? { not: excludeId } : undefined,
      status: { notIn: ["CANCELLED", "NO_SHOW"] },
      services: { some: { staffId: { in: staffIds } } },
      startTime: { lt: new Date(windowEnd) },
      endTime: { gt: new Date(windowStart) },
    },
    select: {
      startTime: true,
      services: { orderBy: { order: "asc" }, select: { staffId: true, duration: true, segmentEnd: true } },
    },
  });

  for (const c of candidates) {
    const otherSegs = busySegments(c.startTime.getTime(), c.services);
    for (const a of segments) {
      for (const b of otherSegs) {
        // Same provider AND overlapping time slice → real conflict.
        if (a.staffId === b.staffId && a.startMs < b.endMs && a.endMs > b.startMs) {
          return true;
        }
      }
    }
  }
  return false;
}

// True when a write was rejected by the `no_provider_overlap` exclusion constraint — i.e. the DB
// caught a double-booking (the storage-level backstop behind the hasSegmentConflict pre-check).
export function isOverlapConstraintError(error: unknown): boolean {
  // Match the constraint name / SQLSTATE 23P01 (exclusion_violation) specifically. NOT the generic
  // Prisma P2004 ("a constraint failed") — other CHECKs (e.g. payment_owner_required) share it and
  // must not be mistaken for a scheduling conflict.
  return error instanceof Error && /no_provider_overlap|23P01/i.test(error.message);
}

/**
 * Is this "yyyy-MM-dd" a real calendar day? Not "2026-02-31" (it would roll over into March), nor "2027-13-01"
 * (no date at all: checked without throwing, so a bad date gets a friendly refusal rather than a crash).
 */
export function isRealDay(d: string): boolean {
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
}

/**
 * The warning shown after a timezone change that makes some people's shifts here overlap theirs at another branch
 * (the change is saved anyway): each clash, then what to do about it.
 */
export function shiftClashWarning(clashes: readonly string[]): string {
  return `${clashes.join(" ")} Change one of them on the Schedules page.`;
}

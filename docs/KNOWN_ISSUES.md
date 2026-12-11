# AestheTech - Known Issues & Fixes Needed

> **Usage**: When starting a fix session, paste the relevant prompt below to Claude so it has full context.

---

## Staff Schedule Management

### Fixed: overlap detection for staff shifts

**Status**: Done (2026-11-04, `feature/multi-branch-staff`)
**Files**: `lib/schedule-conflicts.ts`, `lib/actions/schedule.ts`

One person can't work two shifts at once, at any branch. Adding, editing or moving a single shift checks the
person's shifts at every branch. Setting or copying a whole week checks the new shifts against each other and
against the shifts the person has at other branches (`assertNoClashElsewhere`).
Every add, edit, move, week set and copy holds a lock on that person's shifts (`lockStaffSchedule`), so two
such saves for them run one after the other, and a week save decides whether it needs the create, update or delete permission only after taking it.

---

## Staff and Salon Membership

### Fixed: super admins kept out of salons

**Status**: Done (2026-11-05, `feature/multi-branch-staff`)
**Files**: `prisma/constraints.sql`, `lib/super-admin.ts`, `lib/bookable-staff.ts`

A super admin runs the platform and is never one of a salon's people. Two database triggers in
`prisma/constraints.sql` refuse a salon membership for a super admin, and refuse making a salon member a
super admin; promoting the env super-admin account removes its old memberships first. Every staff list,
count, picker and account action also leaves super admins out, as a second guard. Roles live only on the
membership (`UserSalon`); `User.salonId` is just the branch someone last used.

### Fixed: "Takes bookings" is set per branch, and branch places are checked at that branch

**Status**: Done (2026-11-07, `feature/multi-branch-staff`)
**Files**: `lib/branch-authority.ts`, `lib/actions/staff-transfer.ts`, `components/staff/staff-branches-editor.tsx`

"Can take bookings" lives on each membership (`UserSalon.isServiceProvider`), so a stylist at one branch can
work reception at another. The staff profile has a Branches section, and "Add staff" can start someone at
several branches; each row sets the role and bookings at that branch. Who may add, change or remove someone's
place at a branch is judged by the signed-in person's own role at THAT branch (before, the branch page's "Add"
used their role at the branch they were signed in to). The organization's owner may also set a branch Owner's
permission overrides. Name, email, phone, active, password and delete still need the every-branch check.

### Fixed: bookings ignored working hours, and there was no time off

**Status**: Done (2026-12-09, `feature/multi-branch-staff`)
**Files**: `lib/staff-hours.ts`, `lib/actions/time-off.ts`, `components/staff/add-time-off-dialog.tsx`,
`components/staff/staff-time-off-card.tsx`

Every booking path (new, edit, reschedule, calendar drag, reassign, recurring series, free-slot list, custom
time check) refuses a time outside the person's weekly hours at that branch or on their time off. Someone with
no schedule at the branch has no weekly limit; time off applies to everyone. Time off (`TimeOff`, table
`time_off`) is whole days, stored as salon-calendar dates, and belongs to the person, so it counts at every
branch. It records who added it and when; the profile's Time off card shows both, and the calendar's "Off" tooltip
shows who added it. Adding needs `schedules:create`, removing `schedules:delete`. It can be added from the profile or the
Schedules page; the box lists bookings the person already has on those days, to reassign. Staff can't yet
request their own time off (there is no request-and-approve flow).

Accepted on purpose: adding time off doesn't lock out a booking being saved for that person at the same moment.
Such a booking is no different from one made a second before the time off; the Add time off box lists every
booking the person already has on those days, to reassign, and the calendar marks the day "Off".

### Fixed: removing someone or switching off their bookings stranded their upcoming bookings

**Status**: Done (2026-12-08, `feature/multi-branch-staff`)
**Files**: `lib/actions/staff-bookings.ts`, `components/staff/upcoming-bookings-list.tsx`,
`components/appointments/staff-lane-grid.tsx`, `components/appointments/closed-lane-label.tsx`

Removing someone from a branch is refused while they have upcoming bookings there; the confirm box lists them
(10 at a time, continuing from the last one shown) with "Reassign to…" for each. Switching off "Takes
bookings", deactivating, or adding time off lists them the same way but doesn't block. A reassigned
booking remembers who it was taken from (`Appointment.pastStaffIds`); only those people can be put back on it
while they aren't taking new bookings. The calendar's staff view keeps a grey "Doesn't take bookings" lane
for anyone who still has bookings in view; how to turn bookings back on shows only to people who outrank that
person there, the org owner, or a branch Owner, for themselves (`bookingsSwitchableAt`).

---

## Client Management

### Issue: Client filtering by status not implemented

**Status**: Partial — tag filtering and walk-in filtering work, but no status filter
**Task List Reference**: Line 73 in TASK_LIST.md
**Files**: `components/clients/client-search.tsx`, `components/clients/client-table.tsx`

**Problem**: The task says "Implement client filtering (by tags, status)" but only tag filtering and walk-in filtering exist. There is no filter for client status. The Client model only has an `isActive` boolean, not a proper status field. Users cannot filter clients by active/inactive status from the UI.

**Prompt to fix**:
```
In components/clients/client-search.tsx and client-table.tsx, add an
active/inactive status filter for clients. The Client model in
prisma/schema.prisma already has an `isActive` boolean field. Add a
filter dropdown or toggle (similar to the existing tag filter in
client-search.tsx lines 87-113) that lets users filter by:
- All clients (default)
- Active clients only (isActive = true)
- Inactive clients only (isActive = false)
Pass the filter as a URL query parameter and apply it in the client
list query.
```

---

## File-size shrink backlog

**Rule** (see `CLAUDE.md` § Gates before every commit): new files stay under **500 lines**, new
components under **200**. A file already over its limit must not grow — any PR that touches one either
splits it or says why not. This is the list of current offenders to burn down over time; the whole list was
re-measured on `feature/multi-branch-staff` on 2026-12-11 (every source file under `app/`, `components/` and `lib/`;
tests, type declarations and the vendored `components/ui/*` primitives excluded).

### Non-component files over 500 lines

| Lines | File |
|------:|------|
| 1701 | `lib/actions/recurring-series.ts` |
| 1406 | `lib/actions/appointment.ts` |
| 1002 | `lib/actions/payroll.ts` |
|  944 | `lib/actions/sale.ts` |
|  736 | `lib/actions/user.ts` |
|  715 | `lib/actions/permission.ts` |
|  681 | `lib/actions/schedule.ts` |
|  655 | `lib/actions/role.ts` |
|  639 | `lib/actions/client.ts` |
|  575 | `lib/actions/dashboard.ts` |
|  540 | `lib/actions/invoice.ts` |
|  532 | `lib/utils/recurring.ts` |
|  512 | `lib/actions/salon.ts` |

### Components over 200 lines

| Lines | File |
|------:|------|
| 2295 | `components/appointments/appointment-form.tsx` |
| 1820 | `components/sales/checkout-form.tsx` |
| 1157 | `components/appointments/appointment-calendar.tsx` |
|  922 | `components/appointments/appointment-detail-modal.tsx` |
|  822 | `app/dashboard/settings/roles/roles-client.tsx` |
|  813 | `components/appointments/staff-lane-grid.tsx` |
|  788 | `components/settings/settings-form.tsx` |
|  748 | `components/appointments/series-management-panel.tsx` |
|  704 | `components/reports/reports-charts.tsx` |
|  582 | `components/staff/staff-table.tsx` |
|  526 | `components/schedules/schedule-week-view.tsx` |
|  485 | `components/clients/client-table.tsx` |
|  439 | `app/dashboard/clients/[id]/page.tsx` |
|  431 | `app/dashboard/sales/[id]/page.tsx` |
|  430 | `components/clients/client-form.tsx` |
|  414 | `components/categories/category-manager.tsx` |
|  413 | `components/dashboard/dashboard-widgets.tsx` |
|  406 | `components/sales/sales-table.tsx` |
|  358 | `components/appointments/exception-dates-manager.tsx` |
|  350 | `app/admin/page.tsx` |
|  334 | `components/audit/audit-log-client.tsx` |
|  320 | `app/dashboard/invoices/[id]/page.tsx` |
|  318 | `components/appointments/conflict-resolution-ui.tsx` |
|  317 | `components/reports/report-pdf.tsx` |
|  310 | `components/invoices/invoice-pdf.tsx` |
|  308 | `components/clients/recurring-series-card.tsx` |
|  305 | `components/staff/user-permissions-editor.tsx` |
|  303 | `components/schedules/schedule-pdf.tsx` |
|  300 | `components/payroll/payroll-run-list.tsx` |
|  299 | `components/appointments/pattern-selector.tsx` |
|  294 | `components/payroll/payroll-entry-table.tsx` |
|  286 | `app/admin/salons/[id]/page.tsx` |
|  286 | `components/schedules/schedule-month-view.tsx` |
|  283 | `components/products/product-form.tsx` |
|  262 | `components/clients/loyalty-dashboard.tsx` |
|  258 | `components/sales/refund-dialog.tsx` |
|  258 | `components/staff/staff-form.tsx` |
|  253 | `components/services/service-form.tsx` |
|  249 | `components/expenses/expense-list.tsx` |
|  248 | `components/expenses/expense-form.tsx` |
|  243 | `components/invoices/invoice-table.tsx` |
|  243 | `components/payroll/salary-config-list.tsx` |
|  241 | `components/invoices/invoice-actions.tsx` |
|  239 | `app/admin/salons/new/create-salon-form.tsx` |
|  234 | `components/admin/salon-admin-table.tsx` |
|  234 | `components/payroll/payroll-run-form.tsx` |
|  216 | `app/dashboard/sales/new/page.tsx` |
|  213 | `components/payroll/salary-config-form.tsx` |
|  206 | `components/reports/export-buttons.tsx` |
|  205 | `app/dashboard/payroll/[id]/payroll-run-actions.tsx` |
|  201 | `app/dashboard/page.tsx` |

---

## Prisma imports in client components (shrink backlog)

21 modules import a Prisma **enum** (e.g. `PaymentMethod`, `ShiftType`) as a runtime value from
`@prisma/client` and are reachable from a `"use client"` component — 17 client components plus 4 shared
lib modules (`lib/validations/invoice.ts`, `lib/validations/payroll.ts`, `lib/utils/loyalty.ts`,
`lib/utils/recurring.ts`). The architectural guard in
`lib/server-client-boundary.test.ts` blocks any **new** server-code leak into the browser, but tolerates
these 21 known edges via a `BASELINE` so the gate is green today. Entries are keyed by the **importing
file**, the forbidden target **and the exact runtime names taken from it**, e.g.
`components/sales/checkout-form.tsx :: @prisma/client { PaymentMethod }`, so each one pins exactly one
edge as it is today: a new file, a new forbidden target in a listed file (e.g. adding `@/lib/prisma`
next to a tolerated enum import), or a listed file taking **one more name** from Prisma (another enum,
or `PrismaClient` itself) is a new key and fails. The backlog only shrinks:

- When a PR touches one of these files, change it to import the enum/type from a browser-safe module
  (a `@/lib/constants/*` string-union, or `import type` where only a type is needed) instead of
  `@prisma/client`, then delete its entry (or the cleared name) from `BASELINE` in the test. The
  pattern to copy is `lib/constants/payment-methods.tsx` / `lib/constants/pay-types.ts`: the TYPE is
  `import type`d from Prisma (erased at build time, so it can never drift from the schema) and the
  VALUES are plain string literals in a `Record<Enum, string>` label map, which the compiler keeps
  complete. Cleared so far: `checkout-form.tsx`, `salary-config-form.tsx`, `invoice-actions.tsx`,
  `payment-methods.tsx`.
- An entry may only ever lose names. Never add an entry or a name to make a new leak pass; a new enum
  needed in browser code goes into a browser-safe constants module instead.

The 21 entries live in `BASELINE` in `lib/server-client-boundary.test.ts`; the test fails if any of
them no longer matches (fixed, or its names changed) but is still listed, so the list can't silently
regrow or drift. (Nothing reachable from a client component imports the Prisma **client** itself,
`server-only`, or a Node builtin (`node:fs` or bare `fs`) — those are already clean and always
forbidden.)

---

## Return-type backlog (ratcheted, not a sweep)

`@typescript-eslint/explicit-function-return-type` is OFF in the whole-repo ESLint config because
**308** existing functions lack a return type (measured 2026-12-11 on `feature/multi-branch-staff`,
the way the gate measures it — see the command below; it was 489 when the gate landed on 2026-10-28).
It is enforced by `scripts/lint-changed.mjs` instead: required on every changed line (so this
number never grows) and on every function of a touched file under `--whole-file` (so it shrinks
per PR). This number only goes down; re-measure with:

```bash
npx eslint . --rule '{"@typescript-eslint/explicit-function-return-type":["error",{"allowExpressions":true,"allowTypedFunctionExpressions":true,"allowHigherOrderFunctions":true,"allowDirectConstAssertionInArrowFunctions":true}]}' | grep -c explicit-function-return-type
```

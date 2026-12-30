-- Database-level rules that Prisma's schema language can't express, so they live here and
-- must be re-applied after every `prisma db push` (see the "db:push" npm script, which chains
-- this file automatically). Every statement is idempotent — safe to run repeatedly.

-- A payment must belong to an invoice and/or an appointment. Prevents orphaned payment rows
-- (money that references nothing). Enforced in app code too (lib/payment-guards.ts).
ALTER TABLE "payments" DROP CONSTRAINT IF EXISTS "payment_owner_required";
ALTER TABLE "payments" ADD CONSTRAINT "payment_owner_required"
  CHECK ("invoiceId" IS NOT NULL OR "appointmentId" IS NOT NULL);

-- No provider may be booked for two overlapping time slices. This is the storage-level backstop
-- against double-booking (the app also pre-checks for a friendly message). btree_gist lets a GiST
-- exclusion constraint combine equality on staffId with range-overlap on the busy window.
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Note: no data backfill here. The app writes segmentStart/segmentEnd/active on every booking, and
-- the seed sets them on its sample appointments, so all rows already carry their busy window.
-- DEFERRABLE INITIALLY DEFERRED: the rule is checked once at COMMIT, not after every row. That lets
-- a multi-row update (e.g. rescheduling a multi-service block for the same provider) pass through
-- transient overlapping states while still guaranteeing the final committed state has no overlaps.
ALTER TABLE "appointment_services" DROP CONSTRAINT IF EXISTS "no_provider_overlap";
ALTER TABLE "appointment_services" ADD CONSTRAINT "no_provider_overlap"
  EXCLUDE USING gist (
    "staffId" WITH =,
    tsrange("segmentStart", "segmentEnd", '[)') WITH &&
  )
  WHERE ("active" AND "segmentStart" IS NOT NULL AND "segmentEnd" IS NOT NULL)
  DEFERRABLE INITIALLY DEFERRED;

-- Time off can't end before it starts. Checked in the app too (lib/actions/time-off.ts).
ALTER TABLE "time_off" DROP CONSTRAINT IF EXISTS "time_off_dates_ordered";
ALTER TABLE "time_off" ADD CONSTRAINT "time_off_dates_ordered" CHECK ("endDate" >= "startDate");

-- A super admin runs the platform; they are never one of a salon's people. So a super admin can't be
-- given a salon membership, and someone with a membership can't be made super admin. This is the
-- storage-level backstop for every staff list, count, picker and account check in the app (they also
-- leave super admins out), so an old or forged membership can't slip a super admin into a salon or
-- let a salon owner manage the platform owner's account. lib/super-admin.ts removes an account's
-- memberships before promoting it.
CREATE OR REPLACE FUNCTION "user_salons_no_super_admin"() RETURNS trigger AS $$
DECLARE
  is_super_admin boolean;
BEGIN
  -- Lock the user row whatever its flag (FOR SHARE, held until commit), THEN read the flag. A promotion
  -- running at the same moment either waits for us and then sees this membership (and refuses), or
  -- finished first and we read its new flag (and refuse). Filtering on the flag inside the locking
  -- query would lock nothing in exactly the case that matters.
  SELECT "isSuperAdmin" INTO is_super_admin FROM "users" WHERE "id" = NEW."userId" FOR SHARE;
  IF is_super_admin THEN
    RAISE EXCEPTION 'A super admin cannot be a member of a salon' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "user_salons_no_super_admin" ON "user_salons";
CREATE TRIGGER "user_salons_no_super_admin"
  BEFORE INSERT OR UPDATE OF "userId" ON "user_salons"
  FOR EACH ROW EXECUTE FUNCTION "user_salons_no_super_admin"();

CREATE OR REPLACE FUNCTION "users_super_admin_has_no_salons"() RETURNS trigger AS $$
BEGIN
  IF NEW."isSuperAdmin" AND EXISTS (SELECT 1 FROM "user_salons" WHERE "userId" = NEW."id") THEN
    RAISE EXCEPTION 'Someone who belongs to a salon cannot be made a super admin' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "users_super_admin_has_no_salons" ON "users";
CREATE TRIGGER "users_super_admin_has_no_salons"
  BEFORE INSERT OR UPDATE OF "isSuperAdmin" ON "users"
  FOR EACH ROW EXECUTE FUNCTION "users_super_admin_has_no_salons"();

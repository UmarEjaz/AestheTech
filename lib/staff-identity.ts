import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { SYSTEM_ROLES } from "@/lib/roles";
import { accountChangeRefusal } from "@/lib/user-account-guard";

/** The last 10 digits, so "0300-1234567" and "+92 300 1234567" match; null when too short to mean anything. */
export function phoneKey(phone: string | null | undefined): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 7 ? digits.slice(-10) : null;
}

/**
 * Who in these branches already has this phone number (compared by its last 10 digits, however it was typed)?
 * A phone number belongs to one person, like an email. `exceptUserId`: leave them out (their own edit).
 */
export async function orgUserWithPhone(
  salonIds: string[],
  phone: string | null | undefined,
  exceptUserId?: string,
  db: Pick<typeof prisma, "$queryRaw"> = prisma
): Promise<{ id: string; firstName: string; lastName: string } | null> {
  const key = phoneKey(phone);
  if (!key || salonIds.length === 0) return null;
  // Phones are stored as typed, so compare digits only; within the organization, so it stays a small search
  const rows = await db.$queryRaw<{ id: string; firstName: string; lastName: string }[]>`
    SELECT DISTINCT u."id", u."firstName", u."lastName" FROM "users" u
    JOIN "user_salons" us ON us."userId" = u."id" AND us."isActive" = true AND us."salonId" IN (${Prisma.join(salonIds)})
    WHERE u."isSuperAdmin" = false AND u."phone" IS NOT NULL AND u."id" <> ${exceptUserId ?? ""}
      AND RIGHT(regexp_replace(u."phone", '[^0-9]', '', 'g'), 10) = ${key}
    LIMIT 1`;
  return rows[0] ?? null;
}

/**
 * One change to the organization's people at a time (inside a transaction, held until it ends): so two saves at
 * once can't both find a phone number free, or both fit under the staff limit.
 */
export async function lockOrgPeople(tx: Pick<typeof prisma, "$executeRaw">, orgRootId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orgRootId}))`;
}

/** The message when a phone number is already someone else's. */
export const phoneTaken = (p: { firstName: string; lastName: string }): string =>
  `This phone number already belongs to ${p.firstName} ${p.lastName}. Each person needs their own phone number.`;

/**
 * May the actor make a change that counts at every branch for this person (deactivate, delete, name, email,
 * phone, password, time off)? For someone else, they must be above the person at every branch the person works
 * at. For yourself (asked here by the time-off and deactivate boxes): nobody, except the organization's owner
 * (nobody is above them) and a super admin. Your own name, email and phone are edited on your profile instead,
 * and your own account can never be switched off.
 */
export async function everyBranchRefusal(
  actor: { userId: string; salonId: string; isSuperAdmin: boolean },
  target: { id: string; firstName: string },
  db?: Pick<Prisma.TransactionClient, "userSalon" | "salon" | "roleDefinition">, // inside a save, to decide under its locks
): Promise<string | null> {
  if (target.id !== actor.userId) return accountChangeRefusal(actor, target, db);
  if (actor.isSuperAdmin) return null;
  const salon = await (db ?? prisma).salon.findUnique({ where: { id: actor.salonId }, select: { id: true, parentSalonId: true } });
  const ownsOrg = salon
    ? await (db ?? prisma).userSalon.findFirst({
        where: { userId: actor.userId, salonId: salon.parentSalonId ?? salon.id, isActive: true, roleDefinition: { isSystem: true, slug: SYSTEM_ROLES.OWNER } },
        select: { id: true },
      })
    : null;
  return ownsOrg ? null : "This action can only be performed by someone with a higher-level role than yours.";
}

"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { ActionResult } from "@/lib/types";
import { checkAuth, checkAuthBasic } from "@/lib/auth-helpers";
import { logAudit } from "./audit";
import { invalidateDashboardCache } from "@/lib/redis";
import { shiftsOverlappingElsewhere } from "@/lib/schedule-conflicts";
import { hasPermission } from "@/lib/permissions";
import { isModuleEnabled } from "./modules";
import { BOOKING_MODES, type BookingMode } from "@/lib/constants/booking-modes";
import { RECEIPT_SIZES, asReceiptSize, type ReceiptSize } from "@/lib/constants/receipt-sizes";

// The DB stores defaultBookingMode as a plain String; normalize it to the typed union on read.
function asBookingMode(value: string): BookingMode {
  return value === "WALK_IN" ? "WALK_IN" : "APPOINTMENT";
}

export interface SettingsData {
  id: string;
  salonName: string;
  salonAddress: string | null;
  salonPhone: string | null;
  salonEmail: string | null;
  salonLogo: string | null;
  timezone: string;
  currencyCode: string;
  taxRate: number;
  taxNumber: string | null; // business tax/VAT/GST registration number for invoices & receipts
  receiptFooter: string | null; // optional terms/footer note at the foot of receipts & invoices
  businessHoursStart: string;
  businessHoursEnd: string;
  appointmentInterval: number;
  allowOnlineBooking: boolean;
  // Which mode the "New booking" screen opens in by default (Walk-in here now / Appointment later).
  defaultBookingMode: BookingMode;
  // Paper size for printed/downloaded customer receipts (thermal 80/58mm or A5/A4).
  receiptSize: ReceiptSize;
  loyaltyProgramEnabled: boolean;
  loyaltyPointsPerDollar: number;
  goldThreshold: number;
  platinumThreshold: number;
  memberMultiplier: number;
  goldMultiplier: number;
  platinumMultiplier: number;
  pointsPerDollar: number;
  birthdayBonusEnabled: boolean;
  birthdayBonusPoints: number;
  pointsExpiryEnabled: boolean;
  pointsExpiryMonths: number;
  allowPartialPayment: boolean;
  allowPayLater: boolean;
}

/** Fetches salon settings, creating defaults if none exist. */
export async function getSettings(): Promise<ActionResult<SettingsData>> {
  const authResult = await checkAuthBasic();
  if (!authResult) {
    return { success: false, error: "Unauthorized" };
  }

  try {
    const salonId = authResult.salonId;

    const settings = await prisma.settings.findUnique({ where: { salonId } });

    if (!settings) {
      // Create default settings if none exist
      const defaultSettings = await prisma.settings.create({
        data: {
          salonId,
          salonName: "AestheTech Salon",
          salonAddress: null,
          salonPhone: null,
          salonEmail: null,
          salonLogo: null,
          timezone: "UTC",
          currencyCode: "USD",
          taxRate: 0,
          taxNumber: null,
          receiptFooter: null,
          businessHoursStart: "09:00",
          businessHoursEnd: "19:00",
          appointmentInterval: 30,
          allowOnlineBooking: true,
          defaultBookingMode: "APPOINTMENT",
          receiptSize: "THERMAL_80",
          loyaltyProgramEnabled: true,
          loyaltyPointsPerDollar: 1,
          goldThreshold: 500,
          platinumThreshold: 1000,
          memberMultiplier: 1.0,
          goldMultiplier: 1.5,
          platinumMultiplier: 2.0,
          pointsPerDollar: 100,
          birthdayBonusEnabled: true,
          birthdayBonusPoints: 50,
          pointsExpiryEnabled: false,
          pointsExpiryMonths: 12,
          allowPartialPayment: false,
          allowPayLater: false,
        },
      });

      return {
        success: true,
        data: {
          ...defaultSettings,
          defaultBookingMode: asBookingMode(defaultSettings.defaultBookingMode),
          receiptSize: asReceiptSize(defaultSettings.receiptSize),
          taxRate: Number(defaultSettings.taxRate),
          memberMultiplier: Number(defaultSettings.memberMultiplier),
          goldMultiplier: Number(defaultSettings.goldMultiplier),
          platinumMultiplier: Number(defaultSettings.platinumMultiplier),
        },
      };
    }

    return {
      success: true,
      data: {
        ...settings,
        defaultBookingMode: asBookingMode(settings.defaultBookingMode),
        receiptSize: asReceiptSize(settings.receiptSize),
        taxRate: Number(settings.taxRate),
        memberMultiplier: Number(settings.memberMultiplier),
        goldMultiplier: Number(settings.goldMultiplier),
        platinumMultiplier: Number(settings.platinumMultiplier),
      },
    };
  } catch (error) {
    console.error("Error fetching settings:", error);
    return { success: false, error: "Failed to fetch settings" };
  }
}

type DocumentFields = { taxNumber?: string | null; receiptFooter?: string | null };

/** Trim the free-text document fields; a blank value becomes null so it never prints as an empty line. */
function normalizeDocumentFields<T extends DocumentFields>(input: T): Omit<T, keyof DocumentFields> & DocumentFields {
  return {
    ...input,
    ...(input.taxNumber != null ? { taxNumber: input.taxNumber.trim() || null } : {}),
    ...(input.receiptFooter != null ? { receiptFooter: input.receiptFooter.trim() || null } : {}),
  };
}

/**
 * Before a timezone change is saved: the shifts here it would newly make overlap shifts at another branch (not
 * those overlapping already), so Settings can ask first (it may still be saved: it may be fixing a wrong timezone).
 * None when it isn't a change. `canSeeSchedules`: whether this person can open the Schedules page to fix them.
 */
export async function previewTimezoneOverlaps(timezone: string): Promise<ActionResult<{ clashes: string[]; more: number; canSeeSchedules: boolean }>> {
  const authResult = await checkAuth("settings:manage");
  if (!authResult) return { success: false, error: "Unauthorized" };
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    return { success: false, error: "Invalid timezone" };
  }
  try {
    const current = await prisma.settings.findUnique({ where: { salonId: authResult.salonId }, select: { timezone: true } });
    if (!current) return { success: false, error: "Settings not found" };
    const [found, canView, schedulesOn] = await Promise.all([
      current.timezone === timezone ? { clashes: [], more: 0 } : shiftsOverlappingElsewhere(prisma, authResult.salonId, timezone, { except: current.timezone }),
      hasPermission(authResult.roleId || null, "schedules:view", authResult.isSuperAdmin, authResult.salonId, authResult.userId),
      isModuleEnabled(authResult.salonId, "schedules"),
    ]);
    return { success: true, data: { ...found, canSeeSchedules: canView && (authResult.isSuperAdmin || schedulesOn) } }; // a super admin opens it even with the module off
  } catch (error) {
    console.error("Error checking shifts for a timezone change:", error);
    return { success: false, error: "Couldn't check the shifts for that timezone. Please try again." };
  }
}

/** Updates salon settings with server-side validation for thresholds, multipliers, and loyalty fields. */
export async function updateSettings(
  input: Partial<Omit<SettingsData, "id">>
): Promise<ActionResult<SettingsData & { shiftClashes?: { clashes: string[]; more: number } }>> {
  const data = normalizeDocumentFields(input);
  const authResult = await checkAuth("settings:manage");
  if (!authResult) {
    return { success: false, error: "Unauthorized" };
  }

  try {
    const existingSettings = await prisma.settings.findUnique({
      where: { salonId: authResult.salonId },
    });

    if (!existingSettings) {
      return { success: false, error: "Settings not found" };
    }

    // Validate timezone if provided. Use Intl.DateTimeFormat (accepts "UTC" and all
    // IANA zones) rather than supportedValuesOf, which omits "UTC" in some runtimes.
    if (data.timezone !== undefined) {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: data.timezone });
      } catch {
        return { success: false, error: "Invalid timezone" };
      }
    }

    // Validate default booking mode against the single allowed-values source of truth.
    if (
      data.defaultBookingMode !== undefined &&
      !BOOKING_MODES.includes(data.defaultBookingMode)
    ) {
      return { success: false, error: "Invalid default booking mode" };
    }

    // Validate the receipt paper size against the allowed-values source of truth.
    if (data.receiptSize !== undefined && !RECEIPT_SIZES.includes(data.receiptSize)) {
      return { success: false, error: "Invalid receipt size" };
    }

    // Cap the (already trimmed) free-text document fields server-side too, not just in the client zod:
    // server actions are directly callable, and an unbounded string would persist and bloat every
    // receipt/invoice render.
    if (data.taxNumber != null && data.taxNumber.length > 50) {
      return { success: false, error: "Tax number must be 50 characters or fewer" };
    }
    if (data.receiptFooter != null && data.receiptFooter.length > 300) {
      return { success: false, error: "Footer note must be 300 characters or fewer" };
    }

    // Validate currency code if provided
    if (data.currencyCode !== undefined) {
      try {
        new Intl.NumberFormat("en-US", { style: "currency", currency: data.currencyCode });
      } catch {
        return { success: false, error: "Invalid currency code" };
      }
    }

    // Validate the booking interval: a whole number of minutes within the allowed 15–120 range,
    // so a bad value can never be stored and feed into slot generation.
    if (
      data.appointmentInterval !== undefined &&
      (!Number.isInteger(data.appointmentInterval) ||
        data.appointmentInterval < 15 ||
        data.appointmentInterval > 120)
    ) {
      return { success: false, error: "Appointment interval must be a whole number between 15 and 120 minutes" };
    }

    // Validate tier thresholds if provided
    const goldThreshold = data.goldThreshold ?? existingSettings.goldThreshold;
    const platinumThreshold = data.platinumThreshold ?? existingSettings.platinumThreshold;
    if (platinumThreshold <= goldThreshold) {
      return { success: false, error: "Platinum threshold must be greater than Gold threshold" };
    }

    const pointsPerDollar = data.pointsPerDollar ?? existingSettings.pointsPerDollar;
    if (pointsPerDollar < 1) {
      return { success: false, error: "Redemption rate must be at least 1 point per currency unit" };
    }

    // Validate multipliers if provided
    const memberMult = data.memberMultiplier ?? Number(existingSettings.memberMultiplier);
    const goldMult = data.goldMultiplier ?? Number(existingSettings.goldMultiplier);
    const platMult = data.platinumMultiplier ?? Number(existingSettings.platinumMultiplier);
    if (memberMult > goldMult || goldMult > platMult) {
      return { success: false, error: "Tier multipliers must be in ascending order (Member <= Gold <= Platinum)" };
    }

    // Validate birthday bonus points if provided
    const birthdayBonusPoints = data.birthdayBonusPoints ?? existingSettings.birthdayBonusPoints;
    if (birthdayBonusPoints < 1) {
      return { success: false, error: "Birthday bonus points must be at least 1" };
    }

    // Validate points expiry months if provided
    const pointsExpiryMonths = data.pointsExpiryMonths ?? existingSettings.pointsExpiryMonths;
    if (pointsExpiryMonths < 1) {
      return { success: false, error: "Points expiry period must be at least 1 month" };
    }

    const updatedSettings = await prisma.settings.update({
      where: { id: existingSettings.id },
      data,
    });

    // Recalculate all client tiers if thresholds changed
    const thresholdsChanged =
      data.goldThreshold !== undefined || data.platinumThreshold !== undefined;
    if (thresholdsChanged) {
      await prisma.loyaltyPoints.updateMany({
        where: { salonId: authResult.salonId, balance: { gte: updatedSettings.platinumThreshold } },
        data: { tier: "PLATINUM" },
      });
      await prisma.loyaltyPoints.updateMany({
        where: {
          salonId: authResult.salonId,
          balance: { gte: updatedSettings.goldThreshold, lt: updatedSettings.platinumThreshold },
        },
        data: { tier: "GOLD" },
      });
      await prisma.loyaltyPoints.updateMany({
        where: { salonId: authResult.salonId, balance: { lt: updatedSettings.goldThreshold } },
        data: { tier: "MEMBER" },
      });
    }

    const changes: Record<string, { from: string | null; to: string | null }> = {};
    for (const key of Object.keys(data)) {
      const newVal = (data as Record<string, unknown>)[key];
      const oldVal = (existingSettings as Record<string, unknown>)[key];
      if (newVal !== undefined && String(newVal) !== String(oldVal)) {
        changes[key] = { from: String(oldVal), to: String(newVal) };
      }
    }

    await logAudit({
      action: "SETTINGS_UPDATED",
      entityType: "Settings",
      entityId: existingSettings.id,
      userId: authResult.userId,
      userRole: authResult.role,
      salonId: authResult.salonId,
      details: changes,
    });

    revalidatePath("/dashboard");
    revalidatePath("/dashboard/settings");
    await invalidateDashboardCache(authResult.salonId);
    // A new timezone can make someone's shifts here overlap theirs at another branch: saved anyway, and said
    const shiftClashes = data.timezone !== undefined && data.timezone !== existingSettings.timezone
      ? await shiftsOverlappingElsewhere(prisma, authResult.salonId, updatedSettings.timezone).catch((e: unknown): { clashes: string[]; more: number } => { console.error("Couldn't check shifts after a timezone change:", e); return { clashes: [], more: 0 }; })
      : { clashes: [], more: 0 };

    return {
      success: true,
      data: {
        ...(shiftClashes.clashes.length > 0 && { shiftClashes }),
        ...updatedSettings,
        defaultBookingMode: asBookingMode(updatedSettings.defaultBookingMode),
        receiptSize: asReceiptSize(updatedSettings.receiptSize),
        taxRate: Number(updatedSettings.taxRate),
        memberMultiplier: Number(updatedSettings.memberMultiplier),
        goldMultiplier: Number(updatedSettings.goldMultiplier),
        platinumMultiplier: Number(updatedSettings.platinumMultiplier),
      },
    };
  } catch (error) {
    console.error("Error updating settings:", error);
    return { success: false, error: "Failed to update settings" };
  }
}

/** Returns the configured IANA timezone, defaulting to "UTC". */
export async function getTimezone(): Promise<string> {
  const result = await getSettings();
  if (result.success) {
    const tz = result.data.timezone;
    try {
      Intl.DateTimeFormat(undefined, { timeZone: tz });
      return tz;
    } catch {
      return "UTC";
    }
  }
  return "UTC";
}

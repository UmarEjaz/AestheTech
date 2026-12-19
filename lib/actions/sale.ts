"use server";

import { addMonths } from "date-fns";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { auditActor } from "@/lib/effective-actor";
import { assertPaymentOwner } from "@/lib/payment-guards";
import { checkAuth } from "@/lib/auth-helpers";
import { hasPermission } from "@/lib/permissions";
import {
  createSaleSchema,
  completeSaleSchema,
  saleSearchSchema,
  CreateSaleInput,
  CompleteSaleInput,
  SaleSearchParams,
} from "@/lib/validations/sale";
import { Prisma, PaymentMethod, InvoiceStatus, AppointmentStatus } from "@prisma/client";
import { getSettings } from "./settings";
import { calculateTier, getTierMultiplier, isBirthday } from "@/lib/utils/loyalty";
import { getNow, getMonthRange, getTodayRange } from "@/lib/utils/timezone";
import { ActionResult } from "@/lib/types";
import { logAudit } from "./audit";
import { invalidateDashboardCache } from "@/lib/redis";
import { getOrganizationSalonIds } from "./branch";

// Include relations for sale list
const saleListInclude = Prisma.validator<Prisma.SaleInclude>()({
  client: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      phone: true,
      email: true,
      isWalkIn: true,
    },
  },
  staff: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
    },
  },
  items: {
    include: {
      service: {
        select: {
          id: true,
          name: true,
          price: true,
          duration: true,
        },
      },
      staff: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
        },
      },
      product: {
        select: {
          id: true,
          name: true,
          price: true,
        },
      },
    },
  },
  invoice: {
    select: {
      id: true,
      invoiceNumber: true,
      status: true,
      total: true,
      tax: true,
      refundedAt: true,
      dueDate: true, // the sale page derives OVERDUE from it (never stored)
      payments: {
        select: {
          id: true,
          amount: true,
          method: true,
          paidAt: true,
        },
        orderBy: { paidAt: "asc" as const },
      },
      refunds: {
        select: {
          id: true,
          amount: true,
          reason: true,
          pointsReversed: true,
          createdAt: true,
          refundedBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
      },
    },
  },
});

export type SaleListItem = Prisma.SaleGetPayload<{
  include: typeof saleListInclude;
}>;

// Generate invoice number
async function generateInvoiceNumber(timezone: string, salonId: string): Promise<string> {
  const now = getNow(timezone);
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");

  // Get count of invoices this month (timezone-aware boundaries)
  const { start, end } = getMonthRange(timezone);

  const count = await prisma.invoice.count({
    where: {
      salonId,
      createdAt: {
        gte: start,
        lte: end,
      },
    },
  });

  const sequence = String(count + 1).padStart(4, "0");
  return `INV-${year}${month}-${sequence}`;
}

// Get sales with filters
export async function getSales(params: SaleSearchParams = {}): Promise<ActionResult<{
  sales: SaleListItem[];
  total: number;
  page: number;
  totalPages: number;
}>> {
  const authResult = await checkAuth("sales:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validatedParams = saleSearchSchema.safeParse(params);
  if (!validatedParams.success) {
    return { success: false, error: "Invalid search parameters" };
  }

  const { query, clientId, staffId, startDate, endDate, page = 1, limit = 20 } = validatedParams.data;
  const safePage = Number.isInteger(page) && page > 0 ? page : 1;
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20;
  const skip = (safePage - 1) * safeLimit;

  // Build date filter
  let dateFilter: Prisma.DateTimeFilter | undefined;
  if (startDate || endDate) {
    dateFilter = {};
    if (startDate) dateFilter.gte = startDate;
    if (endDate) dateFilter.lte = endDate;
  }

  const where: Prisma.SaleWhereInput = {
    salonId: authResult.salonId,
    ...(dateFilter && { createdAt: dateFilter }),
    ...(clientId && { clientId }),
    ...(staffId && { staffId }),
    ...(query && {
      OR: [
        { client: { firstName: { contains: query, mode: "insensitive" } } },
        { client: { lastName: { contains: query, mode: "insensitive" } } },
        { client: { phone: { contains: query } } },
        { invoice: { invoiceNumber: { contains: query, mode: "insensitive" } } },
      ],
    }),
  };

  try {
    const [sales, total] = await Promise.all([
      prisma.sale.findMany({
        where,
        include: saleListInclude,
        orderBy: { createdAt: "desc" },
        skip,
        take: safeLimit,
      }),
      prisma.sale.count({ where }),
    ]);

    return {
      success: true,
      data: {
        sales,
        total,
        page: safePage,
        totalPages: Math.max(1, Math.ceil(total / safeLimit)),
      },
    };
  } catch (error) {
    console.error("Error fetching sales:", error);
    return { success: false, error: "Failed to fetch sales" };
  }
}

// Get single sale
export async function getSale(id: string): Promise<ActionResult<SaleListItem>> {
  const authResult = await checkAuth("sales:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    const sale = await prisma.sale.findFirst({
      where: { id, salonId: authResult.salonId },
      include: saleListInclude,
    });

    if (!sale) {
      return { success: false, error: "Sale not found" };
    }

    return { success: true, data: sale };
  } catch (error) {
    console.error("Error fetching sale:", error);
    return { success: false, error: "Failed to fetch sale" };
  }
}

// Create a new sale (draft)
export async function createSale(data: CreateSaleInput): Promise<ActionResult<SaleListItem>> {
  const authResult = await checkAuth("sales:create");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = createSaleSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { clientId, items, discount, discountType, appointmentId } = validationResult.data;

  // Applying any discount (whole-bill or per-line) requires the sales:discount permission.
  const hasAnyDiscount = discount > 0 || items.some((i) => (i.discount ?? 0) > 0);
  if (hasAnyDiscount) {
    const allowed = await hasPermission(
      authResult.roleId,
      "sales:discount",
      authResult.isSuperAdmin,
      authResult.salonId,
      authResult.userId
    );
    if (!allowed) {
      return { success: false, error: "You don't have permission to apply discounts." };
    }
  }

  try {
    // Get org salon IDs to validate cross-branch references within the organization
    const orgSalonIds = await getOrganizationSalonIds(authResult.salonId);

    // Verify client exists within the organization
    const client = await prisma.client.findFirst({
      where: { id: clientId, salonId: { in: orgSalonIds } },
      select: { isActive: true },
    });

    if (!client || !client.isActive) {
      return { success: false, error: "Client not found or inactive" };
    }

    // If checking out an appointment, verify it belongs to this salon and hasn't
    // already been checked out (one sale per appointment).
    if (appointmentId) {
      const appt = await prisma.appointment.findFirst({
        where: { id: appointmentId, salonId: authResult.salonId },
        select: { clientId: true, sale: { select: { id: true } } },
      });
      if (!appt) {
        return { success: false, error: "Appointment not found" };
      }
      // The appointment must belong to the same client being billed — otherwise a
      // tampered request could attach one client's appointment (and deposit) to another.
      if (appt.clientId !== clientId) {
        return { success: false, error: "This appointment belongs to a different client." };
      }
      if (appt.sale) {
        return { success: false, error: "This appointment has already been checked out." };
      }
    }

    // Verify services and products belong to the organization
    const serviceIds = items.filter((i) => i.serviceId).map((i) => i.serviceId!);
    const productIds = items.filter((i) => i.productId).map((i) => i.productId!);

    const [services, products] = await Promise.all([
      serviceIds.length > 0
        ? prisma.service.findMany({
            where: { id: { in: serviceIds }, salonId: { in: orgSalonIds } },
            select: { id: true, price: true, cost: true, isActive: true },
          })
        : [],
      productIds.length > 0
        ? prisma.product.findMany({
            where: { id: { in: productIds }, salonId: { in: orgSalonIds } },
            select: { id: true, name: true, price: true, cost: true, isActive: true, stock: true },
          })
        : [],
    ]);

    const serviceMap = new Map(services.map((s) => [s.id, s]));
    const productMap = new Map(products.map((p) => [p.id, p]));

    // Validate all services exist and are active
    for (const item of items) {
      if (!item.serviceId && !item.productId) {
        return { success: false, error: "Each sale item must be a service or a product." };
      }
      if (item.serviceId) {
        const service = serviceMap.get(item.serviceId);
        if (!service) {
          return { success: false, error: `Service not found: ${item.serviceId}` };
        }
        if (!service.isActive) {
          return { success: false, error: "One or more services are not available" };
        }
      }
      if (item.productId) {
        const product = productMap.get(item.productId);
        if (!product) {
          return { success: false, error: `Product not found: ${item.productId}` };
        }
        if (!product.isActive) {
          return { success: false, error: "One or more products are not available" };
        }
        if (product.stock < item.quantity) {
          return { success: false, error: `Insufficient stock for "${product.name}". Available: ${product.stock}, requested: ${item.quantity}` };
        }
      }
    }

    // Unit price is ALWAYS taken from the authoritative catalog (serviceMap/productMap), never from
    // the request — otherwise a caller with sales:create could submit a low price and apply an
    // unauthorized discount that bypasses the sales:discount permission.
    const unitPriceFor = (item: (typeof items)[number]): number => {
      if (item.serviceId) return Number(serviceMap.get(item.serviceId)!.price);
      if (item.productId) return Number(productMap.get(item.productId)!.price);
      return 0;
    };

    // Totals with per-line discounts. totalAmount = gross subtotal; itemDiscountTotal = the sum of
    // per-line discounts (each clamped to its line's gross); the whole-bill discount then applies to
    // the net subtotal. Sale.discount stores the combined total so finalAmount = totalAmount − discount.
    let totalAmount = 0;
    let itemDiscountTotal = 0;
    for (const item of items) {
      const lineGross = unitPriceFor(item) * item.quantity;
      totalAmount += lineGross;
      itemDiscountTotal += Math.min(item.discount ?? 0, lineGross);
    }
    const subtotalNet = totalAmount - itemDiscountTotal;

    let overallDiscount = discount;
    if (discountType === "percentage") {
      overallDiscount = (subtotalNet * discount) / 100;
    }
    overallDiscount = Math.min(overallDiscount, subtotalNet);

    const discountAmount = itemDiscountTotal + overallDiscount;
    const finalAmount = Math.max(0, totalAmount - discountAmount);

    // Create sale with items
    const sale = await prisma.sale.create({
      data: {
        salonId: authResult.salonId,
        clientId,
        staffId: authResult.userId,
        appointmentId: appointmentId || null,
        totalAmount,
        discount: discountAmount,
        finalAmount,
        items: {
          create: items.map((item) => {
            // Snapshot cost at time of sale for profit tracking
            let costAtSale: number | null = null;
            if (item.serviceId) {
              const svc = serviceMap.get(item.serviceId);
              if (svc?.cost != null) costAtSale = Number(svc.cost);
            } else if (item.productId) {
              const prod = productMap.get(item.productId);
              if (prod?.cost != null) costAtSale = Number(prod.cost);
            }
            const unitPrice = unitPriceFor(item);
            return {
              salonId: authResult.salonId,
              serviceId: item.serviceId || null,
              staffId: item.staffId || null,
              productId: item.productId || null,
              quantity: item.quantity,
              price: unitPrice,
              discount: Math.min(item.discount ?? 0, unitPrice * item.quantity),
              note: item.note ? item.note : null,
              costAtSale,
            };
          }),
        },
      },
      include: saleListInclude,
    });

    await logAudit({
      action: "SALE_CREATED",
      entityType: "Sale",
      entityId: sale.id,
      ...auditActor(authResult),
      details: { clientId, itemsCount: items.length, totalAmount, finalAmount },
    });

    revalidatePath("/dashboard/sales");
    await invalidateDashboardCache(authResult.salonId);
    return { success: true, data: sale };
  } catch (error) {
    console.error("Error creating sale:", error);
    return { success: false, error: "Failed to create sale" };
  }
}

// Complete sale with payment and generate invoice
export async function completeSale(data: CompleteSaleInput): Promise<ActionResult<{
  sale: SaleListItem;
  invoiceNumber: string;
  pointsEarned: number;
  birthdayBonus: number;
}>> {
  const authResult = await checkAuth("sales:create");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  const validationResult = completeSaleSchema.safeParse(data);
  if (!validationResult.success) {
    return { success: false, error: validationResult.error.issues[0].message };
  }

  const { saleId, payments, redeemPoints, dueDate } = validationResult.data;

  try {
    // Get the sale
    const sale = await prisma.sale.findFirst({
      where: { id: saleId, salonId: authResult.salonId },
      include: {
        invoice: true,
        client: {
          include: { loyaltyPoints: true },
        },
        items: {
          include: {
            service: { select: { points: true } },
            product: { select: { id: true, points: true, stock: true } },
          },
        },
      },
    });

    if (!sale) {
      return { success: false, error: "Sale not found" };
    }

    if (sale.invoice) {
      return { success: false, error: "Sale already has an invoice" };
    }

    // Deposits already taken against the appointment this sale checks out. They
    // count toward the invoice and are re-linked to it inside the transaction.
    const appointmentDeposits = sale.appointmentId
      ? await prisma.payment.findMany({
          where: { appointmentId: sale.appointmentId, invoiceId: null },
          select: { id: true, amount: true },
        })
      : [];
    const depositCents = appointmentDeposits.reduce(
      (sum, p) => sum + Math.round(Number(p.amount) * 100),
      0
    );

    // Validate points redemption
    if (redeemPoints > 0) {
      const clientPoints = sale.client.loyaltyPoints?.balance || 0;
      if (redeemPoints > clientPoints) {
        return { success: false, error: "Insufficient loyalty points" };
      }
    }

    // Get settings for tax rate and loyalty config
    const settingsResult = await getSettings();
    const settings = settingsResult.success ? settingsResult.data : null;
    const tz = settings?.timezone ?? "UTC";
    const taxRate = settings?.taxRate ?? 0;
    const loyaltyEnabled = settings?.loyaltyProgramEnabled ?? true;
    const loyaltyPointsPerDollar = settings?.loyaltyPointsPerDollar ?? 1;
    const pointsPerDollar = settings?.pointsPerDollar ?? 100;
    const birthdayBonusEnabled = settings?.birthdayBonusEnabled ?? true;
    const birthdayBonusPointsSetting = settings?.birthdayBonusPoints ?? 50;
    const pointsExpiryEnabled = settings?.pointsExpiryEnabled ?? false;
    const pointsExpiryMonths = settings?.pointsExpiryMonths ?? 12;

    // Block redemption when loyalty program is disabled
    if (!loyaltyEnabled && redeemPoints > 0) {
      return { success: false, error: "Loyalty program is currently disabled" };
    }

    if (pointsPerDollar <= 0) {
      return { success: false, error: "Invalid loyalty redemption rate configuration" };
    }
    const thresholds = {
      goldThreshold: settings?.goldThreshold ?? 500,
      platinumThreshold: settings?.platinumThreshold ?? 1000,
    };
    const multipliers = {
      memberMultiplier: settings?.memberMultiplier ?? 1.0,
      goldMultiplier: settings?.goldMultiplier ?? 1.5,
      platinumMultiplier: settings?.platinumMultiplier ?? 2.0,
    };

    // Calculate amounts
    const pointsValue = loyaltyEnabled ? redeemPoints / pointsPerDollar : 0;
    const amountAfterPoints = Number(sale.finalAmount) - pointsValue;
    const tax = (amountAfterPoints * taxRate) / 100;
    const totalWithTax = amountAfterPoints + tax;

    // Compare payment vs invoice total using integer-cents to avoid float drift.
    // Partial / pay-later are allowed (under-payment); only an over-payment is rejected. Status derives from amount paid.
    const toIntCents = (n: number): number => Math.round(n * 100);
    const invoiceTotalCents = toIntCents(totalWithTax);
    // A deposit can exceed the (possibly reduced) invoice total — e.g. a service was
    // removed after the deposit was taken. Apply only up to the total toward the invoice;
    // the excess is refunded to the client in cash below.
    const depositAppliedCents = Math.min(depositCents, invoiceTotalCents);
    const overpaidDepositCents = depositCents - depositAppliedCents;
    // Amount collected at checkout PLUS the applied portion of the deposit = total paid.
    const checkoutCents = payments.reduce((sum, p) => sum + toIntCents(p.amount), 0);
    const paymentTotalCents = checkoutCents + depositAppliedCents;
    // Only a checkout over-collection is rejected now (the deposit excess is refunded, not blocked).
    if (paymentTotalCents > invoiceTotalCents) {
      return {
        success: false,
        error: `Amount paid (${(paymentTotalCents / 100).toFixed(2)}) exceeds the invoice total (${(invoiceTotalCents / 100).toFixed(2)})`
      };
    }

    const isFullyPaid = paymentTotalCents >= invoiceTotalCents;
    const invoiceStatus = isFullyPaid
      ? InvoiceStatus.PAID
      : paymentTotalCents > 0
        ? InvoiceStatus.PARTIALLY_PAID
        : InvoiceStatus.PENDING;

    // Enforce per-salon deferred-payment settings (default off = pay-in-full).
    // Full pay-later implies partial is allowed too (owing part is the milder case).
    if (!isFullyPaid) {
      const allowPayLater = settings?.allowPayLater ?? false;
      const allowPartial = (settings?.allowPartialPayment ?? false) || allowPayLater;
      if (paymentTotalCents === 0 && !allowPayLater) {
        return { success: false, error: "Pay-later isn't enabled for this salon — full payment is required." };
      }
      if (paymentTotalCents > 0 && !allowPartial) {
        return { success: false, error: "Partial payments aren't enabled for this salon — collect the full amount." };
      }
    }

    // Generate invoice number
    const invoiceNumber = await generateInvoiceNumber(tz, authResult.salonId);

    // Calculate points earned from this sale
    // Every client has a LoyaltyPoints row (created at client creation), so this is guaranteed to exist.
    if (!sale.client.loyaltyPoints) {
      return { success: false, error: "Client is missing loyalty points record. Please contact support." };
    }
    const currentTier = sale.client.loyaltyPoints.tier;
    const tierMultiplier = loyaltyEnabled ? getTierMultiplier(currentTier, multipliers) : 1;

    let pointsEarned = 0;
    if (loyaltyEnabled) {
      let basePoints = 0;
      for (const item of sale.items) {
        basePoints += (item.service?.points || 0) * item.quantity;
        basePoints += (item.product?.points || 0) * item.quantity;
      }
      // Also add points based on amount spent
      basePoints += Math.floor(Number(sale.finalAmount) * loyaltyPointsPerDollar);
      pointsEarned = Math.floor(basePoints * tierMultiplier);
    }

    // Check if birthday bonus is eligible (pre-compute flag outside transaction)
    const isBirthdayToday = loyaltyEnabled && birthdayBonusEnabled && isBirthday(sale.client.birthday, tz);

    // Calculate expiry date for new transactions using proper calendar months
    // Clamp to last day of target month to avoid overflow (e.g. Jan 31 + 1 month → Feb 28, not Mar 3)
    const expiresAt = pointsExpiryEnabled
      ? (() => {
          const now = getNow(tz);
          const expiry = addMonths(now, pointsExpiryMonths);
          return new Date(expiry.toISOString());
        })()
      : null;

    // Execute transaction
    let birthdayBonusPoints = 0;
    await prisma.$transaction(async (tx) => {
      // Deduct stock for product items
      for (const item of sale.items) {
        if (item.product) {
          const updated = await tx.product.update({
            where: { id: item.product.id },
            data: { stock: { decrement: item.quantity } },
          });
          if (updated.stock < 0) {
            throw new Error(`Insufficient stock for product "${updated.name}"`);
          }
        }
      }

      // Create invoice
      const invoice = await tx.invoice.create({
        data: {
          salonId: authResult.salonId,
          invoiceNumber,
          saleId,
          clientId: sale.clientId,
          amount: amountAfterPoints,
          tax,
          total: totalWithTax,
          status: invoiceStatus,
          paidAt: isFullyPaid ? new Date() : null,
          dueDate: isFullyPaid ? null : (dueDate ?? null),
        },
      });

      // Create payments collected at checkout
      for (const payment of payments) {
        assertPaymentOwner({ invoiceId: invoice.id });
        await tx.payment.create({
          data: {
            invoiceId: invoice.id,
            amount: payment.amount,
            method: payment.method,
          },
        });
      }

      // Apply appointment deposit(s): re-link them to this invoice so they count
      // toward it (keeping appointmentId for provenance).
      if (appointmentDeposits.length > 0) {
        await tx.payment.updateMany({
          where: { id: { in: appointmentDeposits.map((d) => d.id) } },
          data: { invoiceId: invoice.id },
        });
      }

      // Deposit exceeded the (reduced) invoice total: refund the excess in cash (the bill stays fully paid).
      if (overpaidDepositCents > 0) {
        await tx.refund.create({
          data: {
            salonId: authResult.salonId,
            invoiceId: invoice.id,
            amount: overpaidDepositCents / 100,
            reason: "Deposit exceeded the invoice total (services reduced) — excess refunded to the client",
            refundedById: authResult.userId,
          },
        });
      }

      // Mark the checked-out appointment COMPLETED.
      if (sale.appointmentId) {
        await tx.appointment.update({
          where: { id: sale.appointmentId },
          data: { status: AppointmentStatus.COMPLETED },
        });
      }

      // Handle loyalty points (only when program is enabled)
      if (loyaltyEnabled) {
        const currentYear = getNow(tz).getFullYear();

        // Birthday bonus duplicate check inside transaction to prevent race condition
        if (isBirthdayToday) {
          const existingBirthdayBonus = await tx.loyaltyTransaction.findFirst({
            where: {
              clientId: sale.clientId,
              type: "BONUS",
              description: `Birthday bonus ${currentYear}`,
            },
          });
          if (!existingBirthdayBonus) {
            birthdayBonusPoints = birthdayBonusPointsSetting;
          }
        }

        const existingPoints = await tx.loyaltyPoints.findUnique({
          where: { clientId: sale.clientId },
        });

        const totalPointsGained = pointsEarned + birthdayBonusPoints;

        if (existingPoints) {
          // Deduct redeemed points and add earned + birthday bonus points
          const newBalance = existingPoints.balance - redeemPoints + totalPointsGained;
          const newTier = calculateTier(newBalance, thresholds);

          await tx.loyaltyPoints.update({
            where: { clientId: sale.clientId },
            data: { balance: newBalance, tier: newTier },
          });
        } else {
          // Create loyalty points record
          const tier = calculateTier(totalPointsGained, thresholds);

          await tx.loyaltyPoints.create({
            data: {
              salonId: authResult.salonId,
              clientId: sale.clientId,
              balance: totalPointsGained,
              tier,
            },
          });
        }

        // Record loyalty transactions
        if (redeemPoints > 0) {
          await tx.loyaltyTransaction.create({
            data: {
              salonId: authResult.salonId,
              clientId: sale.clientId,
              saleId,
              points: -redeemPoints,
              type: "REDEEMED",
              description: `Redeemed for sale ${invoiceNumber}`,
            },
          });
        }

        if (pointsEarned > 0) {
          const multiplierNote = tierMultiplier > 1 ? ` (${tierMultiplier}x ${currentTier} bonus)` : "";
          await tx.loyaltyTransaction.create({
            data: {
              salonId: authResult.salonId,
              clientId: sale.clientId,
              saleId,
              points: pointsEarned,
              type: "EARNED",
              description: `Earned from sale ${invoiceNumber}${multiplierNote}`,
              expiresAt,
            },
          });
        }

        if (birthdayBonusPoints > 0) {
          await tx.loyaltyTransaction.create({
            data: {
              salonId: authResult.salonId,
              clientId: sale.clientId,
              saleId,
              points: birthdayBonusPoints,
              type: "BONUS",
              description: `Birthday bonus ${currentYear}`,
              expiresAt,
            },
          });
        }
      }
    });

    // Fetch updated sale
    const updatedSale = await prisma.sale.findFirst({
      where: { id: saleId, salonId: authResult.salonId },
      include: saleListInclude,
    });

    await logAudit({
      action: "SALE_COMPLETED",
      entityType: "Sale",
      entityId: saleId,
      ...auditActor(authResult),
      details: { invoiceNumber, subtotal: Number(sale.finalAmount), redeemPoints, tax: Number(tax), total: Number(totalWithTax), pointsEarned, birthdayBonus: birthdayBonusPoints },
    });

    revalidatePath("/dashboard/sales");
    revalidatePath("/dashboard/invoices");
    revalidatePath(`/dashboard/clients/${sale.clientId}`);
    await invalidateDashboardCache(authResult.salonId);

    return {
      success: true,
      data: {
        sale: updatedSale!,
        invoiceNumber,
        pointsEarned,
        birthdayBonus: birthdayBonusPoints,
      },
    };
  } catch (error) {
    console.error("Error completing sale:", error);
    const message = error instanceof Error ? error.message : "Failed to complete sale";
    return { success: false, error: message };
  }
}

// Quick sale - create and complete in one step
export async function quickSale(data: CreateSaleInput & {
  payments: { method: PaymentMethod; amount: number }[];
  redeemPoints?: number;
  dueDate?: Date;
}): Promise<ActionResult<{
  sale: SaleListItem;
  invoiceNumber: string;
  pointsEarned: number;
  birthdayBonus: number;
}>> {
  const authResult = await checkAuth("sales:create");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  // First create the sale
  const createResult = await createSale(data);
  if (!createResult.success) {
    return createResult;
  }

  // Then complete it
  return completeSale({
    saleId: createResult.data.id,
    payments: data.payments,
    redeemPoints: data.redeemPoints || 0,
    dueDate: data.dueDate,
  });
}

// Delete sale (only if no invoice)
export async function deleteSale(id: string): Promise<ActionResult<void>> {
  const authResult = await checkAuth("sales:delete");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    const sale = await prisma.sale.findFirst({
      where: { id, salonId: authResult.salonId },
      include: { invoice: true },
    });

    if (!sale) {
      return { success: false, error: "Sale not found" };
    }

    if (sale.invoice) {
      return { success: false, error: "Cannot delete a sale with an invoice" };
    }

    await prisma.sale.delete({ where: { id } });

    await logAudit({
      action: "SALE_DELETED",
      entityType: "Sale",
      entityId: id,
      ...auditActor(authResult),
      details: { clientId: sale.clientId, totalAmount: Number(sale.totalAmount) },
    });

    revalidatePath("/dashboard/sales");
    await invalidateDashboardCache(authResult.salonId);
    return { success: true, data: undefined };
  } catch (error) {
    console.error("Error deleting sale:", error);
    return { success: false, error: "Failed to delete sale" };
  }
}

// Get today's sales summary
export async function getTodaysSalesSummary(): Promise<ActionResult<{
  count: number;
  revenue: number;
  averageTicket: number;
}>> {
  const authResult = await checkAuth("sales:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    const settingsResult = await getSettings();
    const tz = settingsResult.success ? settingsResult.data.timezone : "UTC";
    const { start: today, end: tomorrow } = getTodayRange(tz);

    const sales = await prisma.sale.findMany({
      where: {
        salonId: authResult.salonId,
        createdAt: { gte: today, lt: tomorrow },
        invoice: { isNot: null },
      },
      select: { finalAmount: true },
    });

    const count = sales.length;
    const revenue = sales.reduce((sum, s) => sum + Number(s.finalAmount), 0);
    const averageTicket = count > 0 ? revenue / count : 0;

    return {
      success: true,
      data: { count, revenue, averageTicket },
    };
  } catch (error) {
    console.error("Error fetching today's sales:", error);
    return { success: false, error: "Failed to fetch sales summary" };
  }
}

// Get client's purchase history (across all branches in the organization)
export async function getClientSales(clientId: string): Promise<ActionResult<SaleListItem[]>> {
  const authResult = await checkAuth("sales:view");
  if (!authResult) {
    return { success: false, error: "You don't have permission to do this." };
  }

  try {
    const orgSalonIds = await getOrganizationSalonIds(authResult.salonId);
    const sales = await prisma.sale.findMany({
      where: { clientId, salonId: { in: orgSalonIds } },
      include: saleListInclude,
      orderBy: { createdAt: "desc" },
      take: 20,
    });

    return { success: true, data: sales };
  } catch (error) {
    console.error("Error fetching client sales:", error);
    return { success: false, error: "Failed to fetch client sales" };
  }
}

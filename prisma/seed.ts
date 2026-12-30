import { PrismaClient, LoyaltyTier, PayType } from "@prisma/client";
import { PERMISSION_REGISTRY, DEFAULT_PERMISSION_ROLES } from "../lib/permissions-defaults";
import { SYSTEM_ROLE_DEFINITIONS, SYSTEM_ROLES } from "../lib/roles";
import bcrypt from "bcryptjs";

const prisma = new PrismaClient();

async function main(): Promise<void> {
  console.log("Starting seed...");

  // Apply partial unique index for system roles.
  // Prisma's @@unique([salonId, slug]) does not enforce uniqueness when salonId is NULL
  // (Postgres treats NULLs as distinct). System roles have salonId=NULL, so we need a
  // partial unique index to guarantee no two system roles can share a slug at the DB level.
  // This runs every seed; IF NOT EXISTS makes it idempotent so it's safe to re-run.
  // When Prisma migrations are set up, fold this into the baseline migration and remove this block.
  await prisma.$executeRawUnsafe(
    `CREATE UNIQUE INDEX IF NOT EXISTS "role_definitions_system_slug_key"
     ON "role_definitions" ("slug") WHERE "salonId" IS NULL;`
  );
  console.log("Ensured partial unique index for system roles");

  // Clean existing data (order matters for foreign keys)
  await prisma.userPermission.deleteMany();
  await prisma.rolePermission.deleteMany();
  await prisma.permission.deleteMany();
  await prisma.payrollEntry.deleteMany();
  await prisma.payrollRun.deleteMany();
  await prisma.salaryConfig.deleteMany();
  await prisma.expense.deleteMany();
  await prisma.expenseCategory.deleteMany();
  await prisma.auditLog.deleteMany();
  await prisma.recurringSeriesAuditLog.deleteMany();
  await prisma.recurringSeriesException.deleteMany();
  await prisma.recurringAppointmentSeries.deleteMany();
  await prisma.loyaltyTransaction.deleteMany();
  await prisma.loyaltyPoints.deleteMany();
  await prisma.payment.deleteMany();
  await prisma.refund.deleteMany();
  await prisma.invoice.deleteMany();
  await prisma.saleItem.deleteMany();
  await prisma.sale.deleteMany();
  await prisma.appointment.deleteMany();
  await prisma.schedule.deleteMany();
  await prisma.product.deleteMany();
  await prisma.service.deleteMany();
  await prisma.productCategory.deleteMany();
  await prisma.serviceCategory.deleteMany();
  await prisma.client.deleteMany();
  await prisma.settings.deleteMany();
  await prisma.userSalon.deleteMany();
  await prisma.user.deleteMany();
  await prisma.roleDefinition.deleteMany();
  await prisma.salon.deleteMany();

  console.log("Cleared existing data");

  // ============================================
  // ROLE DEFINITIONS
  // ============================================
  // Only Owner is a true system role (global, salonId=null, isSystem=true) — locked
  // and shared across all salons. Admin/Staff/Receptionist are created per-salon below
  // (isSystem=false), so each salon can rename, recolour, or delete them like custom roles.
  const ownerDef = SYSTEM_ROLE_DEFINITIONS.find((rd) => rd.slug === SYSTEM_ROLES.OWNER)!;
  const ownerRole = await prisma.roleDefinition.create({
    data: {
      name: ownerDef.name,
      slug: ownerDef.slug,
      description: ownerDef.description,
      color: ownerDef.color,
      hierarchyLevel: ownerDef.hierarchyLevel,
      isSystem: true,
      salonId: null,
    },
  });
  console.log("Created global Owner role");

  // Helper: build a per-salon role lookup map (slug → id) after seeding a salon's roles.
  // Owner is global; Admin/Staff/Receptionist are looked up by salonId+slug.
  const defaultPerSalonSlugs = [SYSTEM_ROLES.ADMIN, SYSTEM_ROLES.STAFF, SYSTEM_ROLES.RECEPTIONIST];

  async function createDefaultSalonRoles(salonId: string): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    map.set(SYSTEM_ROLES.OWNER, ownerRole.id);
    for (const slug of defaultPerSalonSlugs) {
      const def = SYSTEM_ROLE_DEFINITIONS.find((rd) => rd.slug === slug);
      if (!def) throw new Error(`Missing default role definition for slug: "${slug}"`);
      const role = await prisma.roleDefinition.create({
        data: {
          name: def.name,
          slug: def.slug,
          description: def.description,
          color: def.color,
          hierarchyLevel: def.hierarchyLevel,
          isSystem: false,
          salonId,
        },
      });
      map.set(def.slug, role.id);
    }
    return map;
  }

  const requireRole = (map: Map<string, string>, slug: string): string => {
    const id = map.get(slug);
    if (!id) throw new Error(`Missing role for slug: "${slug}" in this salon`);
    return id;
  };

  // Create Default Salon
  const salon = await prisma.salon.create({
    data: {
      name: "AestheTech Salon",
      slug: "aesthetech-salon",
      address: "123 Beauty Street, Suite 100",
      phone: "+1234567890",
      email: "info@aesthetech.com",
      subscriptionStatus: "ACTIVE",
      subscriptionPlan: "PRO",
    },
  });

  console.log("Created salon");

  // Create Settings (1:1 with Salon)
  await prisma.settings.create({
    data: {
      salonId: salon.id,
      salonName: "AestheTech Salon",
      currencyCode: "USD",
      taxRate: 0,
      businessHoursStart: "09:00",
      businessHoursEnd: "19:00",
      appointmentInterval: 30,
      allowOnlineBooking: true,
      loyaltyPointsPerDollar: 1,
    },
  });

  console.log("Created settings");

  // Create per-salon default roles (Admin/Staff/Receptionist) for the default salon
  const defaultSalonRoles = await createDefaultSalonRoles(salon.id);
  console.log("Created per-salon default roles for default salon");

  // Create Users with role and salonId directly
  const hashedPassword = await bcrypt.hash("password123", 10);

  // NOTE: The platform Super Admin is intentionally NOT seeded. Its credentials
  // live only in env (SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD); its DB row is
  // created lazily on first login. See lib/super-admin.ts.

  const owner = await prisma.user.create({
    data: {
      email: "owner@aesthetech.com",
      password: hashedPassword,
      firstName: "Sarah",
      lastName: "Johnson",
      phone: "+1234567890",
      salonId: salon.id,
    },
  });

  const admin = await prisma.user.create({
    data: {
      email: "admin@aesthetech.com",
      password: hashedPassword,
      firstName: "Michael",
      lastName: "Chen",
      phone: "+1234567891",
      salonId: salon.id,
    },
  });

  const staff1 = await prisma.user.create({
    data: {
      email: "emma@aesthetech.com",
      password: hashedPassword,
      firstName: "Emma",
      lastName: "Wilson",
      phone: "+1234567892",
      salonId: salon.id,
    },
  });

  const staff2 = await prisma.user.create({
    data: {
      email: "james@aesthetech.com",
      password: hashedPassword,
      firstName: "James",
      lastName: "Brown",
      phone: "+1234567893",
      salonId: salon.id,
    },
  });

  const lisa = await prisma.user.create({
    data: {
      email: "lisa@aesthetech.com",
      password: hashedPassword,
      firstName: "Lisa",
      lastName: "Martinez",
      phone: "+1234567894",
      salonId: salon.id,
    },
  });

  console.log("Created users");

  // Create UserSalon records for the default salon (using per-salon role IDs).
  // NOTE: superAdmin is intentionally excluded — it is platform-level only.
  const defaultSalonUsers = [
    { user: owner, roleSlug: SYSTEM_ROLES.OWNER, bookable: false },
    { user: admin, roleSlug: SYSTEM_ROLES.ADMIN, bookable: false },
    { user: staff1, roleSlug: SYSTEM_ROLES.STAFF, bookable: true }, // performs services → appears in sale/appointment staff pickers
    { user: staff2, roleSlug: SYSTEM_ROLES.STAFF, bookable: true },
    { user: lisa, roleSlug: SYSTEM_ROLES.RECEPTIONIST, bookable: false },
  ];

  for (const { user: u, roleSlug, bookable } of defaultSalonUsers) {
    await prisma.userSalon.create({
      data: { userId: u.id, salonId: salon.id, roleDefinitionId: requireRole(defaultSalonRoles, roleSlug), isServiceProvider: bookable },
    });
  }

  console.log("Created user-salon associations for default salon");

  // Create a demo branch salon
  const branchSalon = await prisma.salon.create({
    data: {
      name: "AestheTech Downtown",
      slug: "aesthetech-downtown",
      address: "456 Main St, Downtown",
      phone: "+1234567899",
      email: "downtown@aesthetech.com",
      subscriptionStatus: "ACTIVE",
      subscriptionPlan: "PRO",
      parentSalonId: salon.id,
    },
  });

  await prisma.settings.create({
    data: {
      salonId: branchSalon.id,
      salonName: "AestheTech Downtown",
      salonAddress: "456 Main St, Downtown",
      salonPhone: "+1234567899",
      salonEmail: "downtown@aesthetech.com",
    },
  });

  // Create per-salon default roles for the branch salon
  const branchSalonRoles = await createDefaultSalonRoles(branchSalon.id);
  console.log("Created per-salon default roles for branch salon");

  // Give Owner access to the branch (Owner is global, shared role row).
  // superAdmin is intentionally excluded — platform-level only.
  await prisma.userSalon.create({
    data: { userId: owner.id, salonId: branchSalon.id, roleDefinitionId: requireRole(branchSalonRoles, SYSTEM_ROLES.OWNER) },
  });
  // Assign one staff member to both branches (using the branch's per-salon Staff role)
  await prisma.userSalon.create({
    data: { userId: staff1.id, salonId: branchSalon.id, roleDefinitionId: requireRole(branchSalonRoles, SYSTEM_ROLES.STAFF), isServiceProvider: true },
  });

  console.log("Created demo branch salon");

  // ============================================
  // SERVICE CATEGORIES & PRODUCT CATEGORIES
  // ============================================
  const serviceCategories = await Promise.all([
    prisma.serviceCategory.create({
      data: { salonId: salon.id, name: "Hair", icon: "Scissors", color: "#9333EA", isDefault: true },
    }),
    prisma.serviceCategory.create({
      data: { salonId: salon.id, name: "Nails", icon: "Paintbrush", color: "#EC4899", isDefault: true },
    }),
    prisma.serviceCategory.create({
      data: { salonId: salon.id, name: "Skin", icon: "Sparkles", color: "#F59E0B", isDefault: true },
    }),
    prisma.serviceCategory.create({
      data: { salonId: salon.id, name: "Makeup", icon: "Palette", color: "#EF4444", isDefault: true },
    }),
    prisma.serviceCategory.create({
      data: { salonId: salon.id, name: "Massage", icon: "Hand", color: "#22C55E", isDefault: true },
    }),
    prisma.serviceCategory.create({
      data: { salonId: salon.id, name: "Waxing", icon: "Flame", color: "#F97316", isDefault: true },
    }),
    prisma.serviceCategory.create({
      data: { salonId: salon.id, name: "Other", icon: "MoreHorizontal", color: "#6B7280", isDefault: true },
    }),
  ]);

  const svcCatMap = new Map(serviceCategories.map((c) => [c.name, c.id]));

  const productCategories = await Promise.all([
    prisma.productCategory.create({
      data: { salonId: salon.id, name: "Hair Care", icon: "Sparkles", color: "#9333EA", isDefault: true },
    }),
    prisma.productCategory.create({
      data: { salonId: salon.id, name: "Skin Care", icon: "Droplet", color: "#3B82F6", isDefault: true },
    }),
    prisma.productCategory.create({
      data: { salonId: salon.id, name: "Nail Care", icon: "Paintbrush", color: "#EC4899", isDefault: true },
    }),
    prisma.productCategory.create({
      data: { salonId: salon.id, name: "Styling Tools", icon: "Wrench", color: "#F59E0B", isDefault: true },
    }),
    prisma.productCategory.create({
      data: { salonId: salon.id, name: "Accessories", icon: "Gem", color: "#8B5CF6", isDefault: true },
    }),
    prisma.productCategory.create({
      data: { salonId: salon.id, name: "Grooming", icon: "Scissors", color: "#14B8A6", isDefault: true },
    }),
    prisma.productCategory.create({
      data: { salonId: salon.id, name: "Other", icon: "MoreHorizontal", color: "#6B7280", isDefault: true },
    }),
  ]);

  const prodCatMap = new Map(productCategories.map((c) => [c.name, c.id]));

  console.log("Created service and product categories");

  // Create branch-specific services (demonstrates cross-branch service visibility)
  await Promise.all([
    prisma.service.create({
      data: {
        salonId: branchSalon.id,
        name: "Express Facial",
        description: "Quick 30-minute rejuvenating facial",
        duration: 30,
        price: 45.0,
        points: 45,
        categoryId: svcCatMap.get("Skin")!,
      },
    }),
    prisma.service.create({
      data: {
        salonId: branchSalon.id,
        name: "Beard Trim",
        description: "Professional beard trimming and shaping",
        duration: 20,
        price: 20.0,
        points: 20,
        categoryId: svcCatMap.get("Hair")!,
      },
    }),
  ]);

  // Create a client at the branch (visible to main salon too)
  await prisma.client.create({
    data: {
      salonId: branchSalon.id,
      firstName: "David",
      lastName: "Park",
      email: "david.park@example.com",
      phone: "+1555000111",
      tags: ["branch-regular"],
      loyaltyPoints: {
        create: {
          salonId: branchSalon.id,
          balance: 100,
          tier: "MEMBER",
        },
      },
    },
  });

  // Create a product at the branch
  await prisma.product.create({
    data: {
      salonId: branchSalon.id,
      name: "Beard Oil",
      description: "Premium beard conditioning oil",
      sku: "BEARD-OIL-001",
      price: 18.0,
      cost: 8.0,
      stock: 30,
      lowStockThreshold: 5,
      points: 18,
      categoryId: prodCatMap.get("Grooming")!,
    },
  });

  console.log("Created branch services, client, and product");

  // Create Services (salon-scoped)
  const services = await Promise.all([
    prisma.service.create({
      data: {
        salonId: salon.id,
        name: "Haircut - Women",
        description: "Professional haircut for women including wash and style",
        duration: 60,
        price: 75.0,
        points: 75,
        categoryId: svcCatMap.get("Hair")!,
      },
    }),
    prisma.service.create({
      data: {
        salonId: salon.id,
        name: "Haircut - Men",
        description: "Professional haircut for men",
        duration: 30,
        price: 35.0,
        points: 35,
        categoryId: svcCatMap.get("Hair")!,
      },
    }),
    prisma.service.create({
      data: {
        salonId: salon.id,
        name: "Hair Coloring",
        description: "Full hair coloring service",
        duration: 120,
        price: 150.0,
        points: 150,
        categoryId: svcCatMap.get("Hair")!,
      },
    }),
    prisma.service.create({
      data: {
        salonId: salon.id,
        name: "Highlights",
        description: "Partial or full highlights",
        duration: 90,
        price: 120.0,
        points: 120,
        categoryId: svcCatMap.get("Hair")!,
      },
    }),
    prisma.service.create({
      data: {
        salonId: salon.id,
        name: "Blowout",
        description: "Professional blow dry and styling",
        duration: 45,
        price: 50.0,
        points: 50,
        categoryId: svcCatMap.get("Hair")!,
      },
    }),
    prisma.service.create({
      data: {
        salonId: salon.id,
        name: "Manicure",
        description: "Classic manicure with polish",
        duration: 30,
        price: 30.0,
        points: 30,
        categoryId: svcCatMap.get("Nails")!,
      },
    }),
    prisma.service.create({
      data: {
        salonId: salon.id,
        name: "Pedicure",
        description: "Classic pedicure with polish",
        duration: 45,
        price: 45.0,
        points: 45,
        categoryId: svcCatMap.get("Nails")!,
      },
    }),
    prisma.service.create({
      data: {
        salonId: salon.id,
        name: "Gel Nails",
        description: "Gel manicure with UV cure",
        duration: 60,
        price: 55.0,
        points: 55,
        categoryId: svcCatMap.get("Nails")!,
      },
    }),
    prisma.service.create({
      data: {
        salonId: salon.id,
        name: "Facial - Basic",
        description: "Basic facial treatment",
        duration: 60,
        price: 80.0,
        points: 80,
        categoryId: svcCatMap.get("Skin")!,
      },
    }),
    prisma.service.create({
      data: {
        salonId: salon.id,
        name: "Facial - Premium",
        description: "Premium facial with advanced treatments",
        duration: 90,
        price: 150.0,
        points: 150,
        categoryId: svcCatMap.get("Skin")!,
      },
    }),
  ]);

  console.log("Created services");

  // Create Products (salon-scoped)
  await Promise.all([
    prisma.product.create({
      data: {
        salonId: salon.id,
        name: "Argan Oil Shampoo",
        description: "Nourishing shampoo with argan oil for smooth, shiny hair",
        sku: "PROD-001",
        price: 24.99,
        cost: 12.00,
        stock: 25,
        lowStockThreshold: 5,
        points: 25,
        categoryId: prodCatMap.get("Hair Care")!,
      },
    }),
    prisma.product.create({
      data: {
        salonId: salon.id,
        name: "Deep Conditioning Mask",
        description: "Intensive repair treatment for damaged hair",
        sku: "PROD-002",
        price: 34.99,
        cost: 15.00,
        stock: 18,
        lowStockThreshold: 5,
        points: 35,
        categoryId: prodCatMap.get("Hair Care")!,
      },
    }),
    prisma.product.create({
      data: {
        salonId: salon.id,
        name: "Gel Nail Polish Set",
        description: "Set of 6 trending gel nail colors",
        sku: "PROD-003",
        price: 45.00,
        cost: 20.00,
        stock: 12,
        lowStockThreshold: 3,
        points: 45,
        categoryId: prodCatMap.get("Nail Care")!,
      },
    }),
    prisma.product.create({
      data: {
        salonId: salon.id,
        name: "Cuticle Oil",
        description: "Vitamin E enriched cuticle moisturizer",
        sku: "PROD-004",
        price: 12.99,
        cost: 5.00,
        stock: 30,
        lowStockThreshold: 8,
        points: 13,
        categoryId: prodCatMap.get("Nail Care")!,
      },
    }),
    prisma.product.create({
      data: {
        salonId: salon.id,
        name: "Hyaluronic Acid Serum",
        description: "Professional-grade hydrating serum",
        sku: "PROD-005",
        price: 59.99,
        cost: 25.00,
        stock: 8,
        lowStockThreshold: 5,
        points: 60,
        categoryId: prodCatMap.get("Skin Care")!,
      },
    }),
    prisma.product.create({
      data: {
        salonId: salon.id,
        name: "SPF 50 Sunscreen",
        description: "Lightweight daily sun protection",
        sku: "PROD-006",
        price: 28.00,
        cost: 10.00,
        stock: 3,
        lowStockThreshold: 5,
        points: 28,
        categoryId: prodCatMap.get("Skin Care")!,
      },
    }),
  ]);

  console.log("Created products");

  // Create Clients (salon-scoped)
  const clients = await Promise.all([
    prisma.client.create({
      data: {
        salonId: salon.id,
        firstName: "Jennifer",
        lastName: "Smith",
        email: "jennifer.smith@email.com",
        phone: "+1555000001",
        birthday: new Date("1990-05-15"),
        preferences: "Prefers organic products",
        tags: ["regular", "vip"],
      },
    }),
    prisma.client.create({
      data: {
        salonId: salon.id,
        firstName: "David",
        lastName: "Lee",
        email: "david.lee@email.com",
        phone: "+1555000002",
        birthday: new Date("1985-08-22"),
        notes: "Always on time",
        tags: ["regular"],
      },
    }),
    prisma.client.create({
      data: {
        salonId: salon.id,
        firstName: "Maria",
        lastName: "Garcia",
        email: "maria.garcia@email.com",
        phone: "+1555000003",
        birthday: new Date("1992-12-03"),
        allergies: "Sensitive to strong fragrances",
        tags: ["new"],
      },
    }),
    prisma.client.create({
      data: {
        salonId: salon.id,
        firstName: "Robert",
        lastName: "Taylor",
        email: "robert.taylor@email.com",
        phone: "+1555000004",
        preferences: "Prefers afternoon appointments",
        tags: ["regular"],
      },
    }),
    prisma.client.create({
      data: {
        salonId: salon.id,
        firstName: "Amanda",
        lastName: "White",
        email: "amanda.white@email.com",
        phone: "+1555000005",
        birthday: new Date("1988-03-28"),
        tags: ["vip"],
      },
    }),
  ]);

  console.log("Created clients");

  // Create Loyalty Points for clients (salon-scoped)
  await Promise.all(
    clients.map((client, index) =>
      prisma.loyaltyPoints.create({
        data: {
          salonId: salon.id,
          clientId: client.id,
          balance: [500, 250, 100, 750, 1200][index],
          tier: [
            LoyaltyTier.GOLD,
            LoyaltyTier.MEMBER,
            LoyaltyTier.MEMBER,
            LoyaltyTier.GOLD,
            LoyaltyTier.PLATINUM,
          ][index],
        },
      })
    )
  );

  console.log("Created loyalty points");

  // Create Staff Schedules (salon-scoped)
  const daysOfWeek = [1, 2, 3, 4, 5]; // Monday to Friday
  for (const staff of [staff1, staff2]) {
    for (const day of daysOfWeek) {
      await prisma.schedule.create({
        data: {
          salonId: salon.id,
          staffId: staff.id,
          dayOfWeek: day,
          startTime: "09:00",
          endTime: "17:00",
          shiftType: "REGULAR",
          isAvailable: true,
        },
      });
    }
  }

  console.log("Created staff schedules");

  // Sample appointments on the next two weekdays (the sample staff work weekdays), at times in the salon's
  // timezone, which the seed leaves at UTC, so they fall inside opening hours wherever this runs.
  const DAY = 86_400_000;
  const weekday = (ms: number): number => ([0, 6].includes(new Date(ms).getUTCDay()) ? weekday(ms + DAY) : ms);
  const today = weekday(Date.now());
  const tomorrow = weekday(today + DAY);
  const at = (day: number, h: number, m = 0): Date => new Date(Math.floor(day / DAY) * DAY + (h * 60 + m) * 60_000);

  // Single-service samples: the service's busy window (segmentStart/End) spans the whole
  // appointment, and active=true — same shape a real booking writes, so the no_provider_overlap
  // constraint protects seed rows too (no separate SQL backfill needed).
  const a1Start = at(today, 10);
  const a1End = at(today, 11);
  await prisma.appointment.create({
    data: {
      salonId: salon.id,
      clientId: clients[0].id,
      startTime: a1Start,
      endTime: a1End,
      status: "SCHEDULED",
      services: {
        create: [{ salonId: salon.id, serviceId: services[0].id, staffId: staff1.id, price: services[0].price, duration: services[0].duration, order: 0, segmentStart: a1Start, segmentEnd: a1End, active: true }], // Women's haircut
      },
    },
  });

  const a2Start = at(today, 14);
  const a2End = at(today, 14, 30);
  await prisma.appointment.create({
    data: {
      salonId: salon.id,
      clientId: clients[1].id,
      startTime: a2Start,
      endTime: a2End,
      status: "CONFIRMED",
      services: {
        create: [{ salonId: salon.id, serviceId: services[1].id, staffId: staff2.id, price: services[1].price, duration: services[1].duration, order: 0, segmentStart: a2Start, segmentEnd: a2End, active: true }], // Men's haircut
      },
    },
  });

  const a3Start = at(tomorrow, 11);
  const a3End = at(tomorrow, 12);
  await prisma.appointment.create({
    data: {
      salonId: salon.id,
      clientId: clients[2].id,
      startTime: a3Start,
      endTime: a3End,
      status: "SCHEDULED",
      services: {
        create: [{ salonId: salon.id, serviceId: services[8].id, staffId: staff1.id, price: services[8].price, duration: services[8].duration, order: 0, segmentStart: a3Start, segmentEnd: a3End, active: true }], // Basic facial
      },
    },
  });

  console.log("Created appointments");

  // A sample day off for staff2, two weeks on, added by the org owner
  const offDay = at(today + 14 * DAY, 0);
  await prisma.timeOff.create({ data: { salonId: salon.id, staffId: staff2.id, startDate: offDay, endDate: offDay, reason: "Holiday", createdById: owner.id } });

  // ============================================
  // EXPENSE CATEGORIES & EXPENSES
  // ============================================

  const expenseCategories = await Promise.all([
    prisma.expenseCategory.create({
      data: { salonId: salon.id, name: "Rent", icon: "Building2", color: "#6366F1", isDefault: true },
    }),
    prisma.expenseCategory.create({
      data: { salonId: salon.id, name: "Utilities", icon: "Zap", color: "#F59E0B", isDefault: true },
    }),
    prisma.expenseCategory.create({
      data: { salonId: salon.id, name: "Supplies", icon: "Package", color: "#10B981", isDefault: true },
    }),
    prisma.expenseCategory.create({
      data: { salonId: salon.id, name: "Equipment", icon: "Wrench", color: "#8B5CF6", isDefault: true },
    }),
    prisma.expenseCategory.create({
      data: { salonId: salon.id, name: "Marketing", icon: "Megaphone", color: "#EC4899", isDefault: true },
    }),
    prisma.expenseCategory.create({
      data: { salonId: salon.id, name: "Other", icon: "MoreHorizontal", color: "#6B7280", isDefault: true },
    }),
  ]);

  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
  const fifteenDaysAgo = new Date();
  fifteenDaysAgo.setDate(fifteenDaysAgo.getDate() - 15);
  const sevenDaysAgo = new Date();
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

  await prisma.expense.createMany({
    data: [
      {
        salonId: salon.id,
        categoryId: expenseCategories[0].id,
        amount: 2500,
        description: "Monthly rent payment",
        date: thirtyDaysAgo,
        isRecurring: true,
        createdById: owner.id,
      },
      {
        salonId: salon.id,
        categoryId: expenseCategories[1].id,
        amount: 350,
        description: "Electricity bill",
        date: fifteenDaysAgo,
        isRecurring: true,
        createdById: owner.id,
      },
      {
        salonId: salon.id,
        categoryId: expenseCategories[2].id,
        amount: 180,
        description: "Hair color supplies restock",
        date: sevenDaysAgo,
        createdById: owner.id,
      },
      {
        salonId: salon.id,
        categoryId: expenseCategories[3].id,
        amount: 450,
        description: "New hair dryer",
        date: fifteenDaysAgo,
        createdById: owner.id,
      },
      {
        salonId: salon.id,
        categoryId: expenseCategories[4].id,
        amount: 200,
        description: "Social media ads",
        date: sevenDaysAgo,
        isRecurring: true,
        createdById: owner.id,
      },
    ],
  });

  console.log("Created expense categories and sample expenses");

  // ============================================
  // SALARY CONFIGS & PAYROLL
  // ============================================

  // Add "Salaries" expense category if not already in the list
  let salariesCategory = expenseCategories.find((c) => c.name === "Salaries");
  if (!salariesCategory) {
    salariesCategory = await prisma.expenseCategory.create({
      data: { salonId: salon.id, name: "Salaries", icon: "Users", color: "#EF4444", isDefault: true },
    });
  }

  // Create salary configs for staff members
  const salaryConfigDate = new Date("2026-01-01");
  await Promise.all([
    prisma.salaryConfig.create({
      data: {
        salonId: salon.id,
        userId: admin.id,
        payType: PayType.MONTHLY,
        baseRate: 4000,
        effectiveDate: salaryConfigDate,
        notes: "Admin monthly salary",
      },
    }),
    prisma.salaryConfig.create({
      data: {
        salonId: salon.id,
        userId: staff1.id,
        payType: PayType.MONTHLY,
        baseRate: 3000,
        effectiveDate: salaryConfigDate,
        notes: "Stylist monthly salary",
      },
    }),
    prisma.salaryConfig.create({
      data: {
        salonId: salon.id,
        userId: staff2.id,
        payType: PayType.MONTHLY,
        baseRate: 3000,
        effectiveDate: salaryConfigDate,
        notes: "Stylist monthly salary",
      },
    }),
    prisma.salaryConfig.create({
      data: {
        salonId: salon.id,
        userId: lisa.id,
        payType: PayType.MONTHLY,
        baseRate: 2500,
        effectiveDate: salaryConfigDate,
        notes: "Receptionist monthly salary",
      },
    }),
  ]);

  // Create a completed (PAID) payroll run for last month
  const lastMonthStart = new Date(2026, 2, 1); // March 1, 2026
  const lastMonthEnd = new Date(2026, 2, 31); // March 31, 2026

  await prisma.payrollRun.create({
    data: {
      salonId: salon.id,
      periodStart: lastMonthStart,
      periodEnd: lastMonthEnd,
      status: "PAID",
      totalBasePay: 12500,
      totalBonus: 500,
      totalDeductions: 300,
      totalNetPay: 12700,
      paidAt: new Date(2026, 2, 31),
      createdById: owner.id,
      entries: {
        create: [
          {
            userId: admin.id,
            basePay: 4000,
            bonus: 200,
            deductions: 100,
            deductionNotes: "Tax withholding",
            netPay: 4100,
            status: "PAID",
            paidAt: new Date(2026, 2, 31),
          },
          {
            userId: staff1.id,
            basePay: 3000,
            bonus: 150,
            deductions: 100,
            deductionNotes: "Tax withholding",
            netPay: 3050,
            status: "PAID",
            paidAt: new Date(2026, 2, 31),
          },
          {
            userId: staff2.id,
            basePay: 3000,
            bonus: 150,
            deductions: 100,
            deductionNotes: "Tax withholding",
            netPay: 3050,
            status: "PAID",
            paidAt: new Date(2026, 2, 31),
          },
          {
            userId: lisa.id,
            basePay: 2500,
            bonus: 0,
            deductions: 0,
            netPay: 2500,
            status: "PAID",
            paidAt: new Date(2026, 2, 31),
          },
        ],
      },
    },
  });

  // Create a draft payroll run for current month (April 2026)
  const currentMonthStart = new Date(2026, 3, 1); // April 1, 2026
  const currentMonthEnd = new Date(2026, 3, 30); // April 30, 2026

  await prisma.payrollRun.create({
    data: {
      salonId: salon.id,
      periodStart: currentMonthStart,
      periodEnd: currentMonthEnd,
      status: "DRAFT",
      totalBasePay: 12500,
      totalBonus: 0,
      totalDeductions: 0,
      totalNetPay: 12500,
      createdById: owner.id,
      entries: {
        create: [
          { userId: admin.id, basePay: 4000, bonus: 0, deductions: 0, netPay: 4000, status: "PENDING" },
          { userId: staff1.id, basePay: 3000, bonus: 0, deductions: 0, netPay: 3000, status: "PENDING" },
          { userId: staff2.id, basePay: 3000, bonus: 0, deductions: 0, netPay: 3000, status: "PENDING" },
          { userId: lisa.id, basePay: 2500, bonus: 0, deductions: 0, netPay: 2500, status: "PENDING" },
        ],
      },
    },
  });

  console.log("Created salary configs and payroll runs");

  // ============================================
  // PERMISSIONS — Seed global registry + default role assignments
  // ============================================

  // Create all permission records (global registry) in a single bulk insert
  await prisma.permission.createMany({
    data: PERMISSION_REGISTRY.map((p) => ({
      code: p.code,
      module: p.module,
      label: p.label,
      description: p.description,
      sortOrder: p.sortOrder,
    })),
  });

  // Build a code->id lookup map
  const permissionRecords = await prisma.permission.findMany({
    select: { id: true, code: true },
  });
  const permissionIdMap = new Map(permissionRecords.map((p) => [p.code, p.id]));

  // Seed default role-permission assignments for both salons. Each salon has its own
  // Admin/Staff/Receptionist role rows; Owner is shared (global) so the same row is used
  // for both salons but the permission rows are scoped per-salon.
  const salonRoleMaps: Array<{ salonId: string; roleMap: Map<string, string> }> = [
    { salonId: salon.id, roleMap: defaultSalonRoles },
    { salonId: branchSalon.id, roleMap: branchSalonRoles },
  ];
  // Track missing references so a typo in DEFAULT_PERMISSION_ROLES doesn't silently
  // produce a partially-seeded salon. Validate all references FIRST, then write —
  // otherwise an unresolved reference in salon #2 would leave salon #1 partially
  // seeded by the time we throw. Same fail-fast pattern as seed-permissions.ts.
  const missingPermCodes = new Set<string>();
  const missingRoleSlugs = new Set<string>();
  const allRolePermData: Array<{ salonId: string; roleDefinitionId: string; permissionId: string }> = [];
  for (const { salonId: sId, roleMap } of salonRoleMaps) {
    for (const [code, roles] of Object.entries(DEFAULT_PERMISSION_ROLES)) {
      const permId = permissionIdMap.get(code);
      if (!permId) {
        missingPermCodes.add(code);
        continue;
      }
      for (const roleSlug of roles) {
        const rdId = roleMap.get(roleSlug);
        if (!rdId) {
          missingRoleSlugs.add(roleSlug);
          continue;
        }
        allRolePermData.push({ salonId: sId, roleDefinitionId: rdId, permissionId: permId });
      }
    }
  }
  if (missingPermCodes.size > 0 || missingRoleSlugs.size > 0) {
    throw new Error(
      `Seed failed: unresolved references in DEFAULT_PERMISSION_ROLES. ` +
        `Missing permission codes: [${[...missingPermCodes].join(", ")}]. ` +
        `Missing role slugs: [${[...missingRoleSlugs].join(", ")}].`
    );
  }
  await prisma.rolePermission.createMany({ data: allRolePermData });

  console.log("Created permissions and default role assignments");

  console.log("Seed completed successfully!");
  console.log("");
  console.log("Test Accounts:");
  console.log("   Super Admin: Set SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD in .env (min 12 char password)");
  console.log("   Owner: owner@aesthetech.com / password123");
  console.log("   Admin: admin@aesthetech.com / password123");
  console.log("   Staff: emma@aesthetech.com / password123");
  console.log("   Staff: james@aesthetech.com / password123");
  console.log("   Receptionist: lisa@aesthetech.com / password123");
}

main()
  .catch((e) => {
    console.error("Seed failed:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

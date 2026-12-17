import { auth } from "@/lib/auth";
import { NextResponse } from "next/server";

// Routes that don't require authentication
const publicRoutes = ["/", "/login"];

// Routes that require SUPER_ADMIN
const superAdminRoutes = ["/admin"];

// Routes that require a selected salon
const salonRequiredPrefixes = ["/dashboard"];

export default auth((req) => {
  const { nextUrl } = req;
  const isLoggedIn = !!req.auth;
  const pathname = nextUrl.pathname;

  // Allow public routes
  if (publicRoutes.includes(pathname)) {
    // Redirect logged-in users from login page to dashboard
    if (isLoggedIn && pathname === "/login") {
      return NextResponse.redirect(new URL("/dashboard", nextUrl));
    }
    return NextResponse.next();
  }

  // Redirect unauthenticated users to login
  if (!isLoggedIn) {
    const loginUrl = new URL("/login", nextUrl);
    loginUrl.searchParams.set("callbackUrl", pathname);
    return NextResponse.redirect(loginUrl);
  }

  const user = req.auth?.user;
  // Control-plane access keys off the REAL platform identity, regardless of
  // whether the super admin is currently impersonating a tenant user.
  const isPlatformAdmin = user?.isPlatformAdmin ?? false;

  // An expired impersonation window no longer grants salon access — drop the
  // active salon so the super admin is bounced back to the platform plane.
  const impersonation = user?.impersonation;
  const impersonationExpired = impersonation ? impersonation.expiresAt <= Date.now() : false;
  const salonId = impersonationExpired ? null : user?.salonId;

  // SUPER_ADMIN routes (/admin/*)
  for (const route of superAdminRoutes) {
    if (pathname.startsWith(route)) {
      if (!isPlatformAdmin) {
        return NextResponse.redirect(new URL("/dashboard", nextUrl));
      }
      return NextResponse.next();
    }
  }

  // Dashboard routes require a salon
  for (const prefix of salonRequiredPrefixes) {
    if (pathname.startsWith(prefix)) {
      if (!salonId) {
        // Super admins without a salon can access /admin instead
        if (isPlatformAdmin) {
          return NextResponse.redirect(new URL("/admin", nextUrl));
        }
        // User has no salon — sign them out to avoid infinite redirect loop
        return NextResponse.redirect(new URL("/api/auth/no-branch", nextUrl));
      }
    }
  }

  return NextResponse.next();
});

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - api (API routes)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     */
    "/((?!api|_next/static|_next/image|favicon.ico).*)",
  ],
};

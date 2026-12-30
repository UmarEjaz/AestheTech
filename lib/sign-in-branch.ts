/**
 * Which branch someone lands at when they sign in, and their role there. A person's role lives only on
 * their membership at each branch (UserSalon); the user row just remembers the branch they last used.
 * Lands there if they still work there, otherwise at the first branch they still do. `memberships` must be
 * their ACTIVE memberships at ACTIVE salons. Returns null when there is none (no sign-in).
 */
export function pickSignInBranch<M extends { salonId: string }>(lastUsedSalonId: string | null, memberships: readonly M[]): M | null {
  return memberships.find((m) => m.salonId === lastUsedSalonId) ?? memberships[0] ?? null;
}

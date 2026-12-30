import { prisma } from "@/lib/prisma";
import { Prisma } from "@prisma/client";

/**
 * Run a database transaction at the strictest ("Serializable") isolation level, so two
 * requests that read-then-write the same rows at the same instant can't both succeed with
 * stale reads (prevents write-skew, e.g. two deposits both fitting under the same balance).
 *
 * Serializable transactions can legitimately fail with a write-conflict/deadlock (Prisma
 * error P2034); that just means "someone else got there first — try again". We retry a few
 * times before giving up.
 */
/**
 * "Someone else got there first": P2034 from a normal query, or the same database error (40001) raised by a raw
 * query, such as a hold on rows another save changed after this one started.
 */
export function isSerializationFailure(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  return error.code === "P2034" || (error.code === "P2010" && (error.meta as { code?: unknown } | undefined)?.code === "40001");
}

export async function runSerializable<T>(
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  maxRetries = 3
): Promise<T> {
  // Seeded so a non-positive maxRetries (loop never runs) still throws a real error, not undefined.
  let lastError: unknown = new Error("runSerializable: no attempt was made");
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await prisma.$transaction(fn, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (error) {
      if (isSerializationFailure(error)) {
        lastError = error;
        // Exponential backoff + jitter so two colliding requests don't retry in lockstep and keep
        // conflicting. Skip the wait after the final attempt.
        if (attempt < maxRetries) {
          const backoffMs = Math.min(200, 2 ** attempt * 10) + Math.random() * 20;
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
        }
        continue; // retryable serialization conflict
      }
      throw error;
    }
  }
  throw lastError;
}

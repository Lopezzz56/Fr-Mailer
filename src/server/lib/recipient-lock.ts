import type { Prisma } from "@prisma/client";
import type prisma from "../db.js";

type DbLike = typeof prisma | Prisma.TransactionClient;

/**
 * Canonical PostgreSQL transaction-scoped advisory lock hierarchy for send eligibility.
 *
 * ALWAYS acquire in this strict total order to prevent deadlocks:
 *   1. Global email suppression lock: `pr6:suppression:<email-lower>`
 *   2. Campaign-recipient lock:       `pr6:recipient:<campaignId>:<email-lower>`
 *
 * When locking multiple emails inside one transaction (e.g. bulk screening decisions),
 * sort email addresses in ascending lexicographical order first.
 *
 * Locks are automatically released on COMMIT/ROLLBACK and are NEVER held across SMTP I/O.
 */
export async function acquireSuppressionLock(tx: DbLike, email: string): Promise<void> {
  if (typeof (tx as { $executeRaw?: unknown }).$executeRaw !== "function") {
    return;
  }
  const key = `pr6:suppression:${email.toLowerCase().trim()}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

export async function acquireRecipientLock(
  tx: DbLike,
  campaignId: string,
  email: string
): Promise<void> {
  if (typeof (tx as { $executeRaw?: unknown }).$executeRaw !== "function") {
    return;
  }
  const key = `pr6:recipient:${campaignId}:${email.toLowerCase().trim()}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

export async function acquireEmailAndRecipientLocks(
  tx: DbLike,
  campaignId: string,
  email: string
): Promise<void> {
  await acquireSuppressionLock(tx, email);
  await acquireRecipientLock(tx, campaignId, email);
}

import type { Prisma } from "@prisma/client";
import type prisma from "../db.js";

type DbLike = typeof prisma | Prisma.TransactionClient;

/**
 * Acquires a PostgreSQL transaction-scoped advisory lock for a single (campaignId, recipientEmail)
 * pair so that:
 *   1. Meeting booking (`updateConversation`)
 *   2. Follow-up creation (`onStepSent`)
 *   3. SMTP dispatch-start transition (`sendOneDetailed`)
 * cannot interleave or race on the same recipient within a campaign.
 *
 * The lock is automatically released when the enclosing transaction commits or rolls back
 * and is NEVER held across SMTP network I/O.
 */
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

import type { Prisma, SuppressionReason } from "@prisma/client";
import type prisma from "../db.js";

type DbLike = typeof prisma | Prisma.TransactionClient;

/**
 * Suppression reason severity hierarchy.
 * Higher rank = stronger compliance protection. A weaker reason NEVER downgrades
 * a stronger existing suppression (e.g. HARD_BOUNCE or SPAM_COMPLAINT is never
 * downgraded to UNSUBSCRIBE; UNSUBSCRIBE always upgrades MANUAL).
 */
export const SUPPRESSION_PRIORITY: Record<SuppressionReason, number> = {
  SOFT_BOUNCE: 1,
  MANUAL: 2,
  INVALID_EMAIL: 3,
  DOMAIN_SUPPRESSION: 3,
  UNSUBSCRIBE: 4,
  HARD_BOUNCE: 5,
  SPAM_COMPLAINT: 6,
};

export const COMPLIANCE_SUPPRESSION_REASONS = new Set<string>([
  "UNSUBSCRIBE",
  "SPAM_COMPLAINT",
  "HARD_BOUNCE",
]);

export function isComplianceSuppressionReason(reason: string): boolean {
  return COMPLIANCE_SUPPRESSION_REASONS.has(reason);
}

/**
 * Idempotently creates or upgrades a global SuppressionEntry inside a transaction
 * that already holds `acquireSuppressionLock(tx, email)`.
 *
 * - Missing row -> inserts with the given reason/source/campaignId/metadata.
 * - Existing weaker reason (e.g. MANUAL -> UNSUBSCRIBE) -> upgrades reason/source/campaignId
 *   while preserving prior entry details under `metadata.previousSuppression`.
 * - Existing equal or stronger reason (e.g. repeated UNSUBSCRIBE, or HARD_BOUNCE /
 *   SPAM_COMPLAINT) -> leaves the existing row untouched.
 */
export async function upsertComplianceSuppression(
  tx: DbLike,
  params: {
    email: string;
    reason: SuppressionReason;
    source: string;
    campaignId?: string | null;
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  const existing = await tx.suppressionEntry.findUnique({
    where: { email: params.email },
  });

  if (!existing) {
    await tx.suppressionEntry.upsert({
      where: { email: params.email },
      update: {},
      create: {
        email: params.email,
        reason: params.reason,
        source: params.source,
        campaignId: params.campaignId ?? null,
        metadata: (params.metadata ?? {}) as Prisma.InputJsonValue,
      },
    });
    return;
  }

  const incomingRank = SUPPRESSION_PRIORITY[params.reason] ?? 0;
  const existingRank = SUPPRESSION_PRIORITY[existing.reason] ?? 0;

  if (incomingRank <= existingRank) {
    return;
  }

  const existingMeta =
    existing.metadata && typeof existing.metadata === "object" && !Array.isArray(existing.metadata)
      ? (existing.metadata as Record<string, unknown>)
      : {};

  await tx.suppressionEntry.update({
    where: { email: params.email },
    data: {
      reason: params.reason,
      source: params.source,
      campaignId: params.campaignId ?? existing.campaignId,
      expiresAt: null,
      metadata: {
        ...existingMeta,
        ...(params.metadata ?? {}),
        previousSuppression: {
          reason: existing.reason,
          source: existing.source,
          campaignId: existing.campaignId,
          replacedAt: new Date().toISOString(),
        },
      } as Prisma.InputJsonValue,
    },
  });
}

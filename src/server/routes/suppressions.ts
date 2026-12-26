// Suppression list: addresses that must never receive campaign email
import { Router } from "express";
import type { Prisma } from "@prisma/client";
import prisma from "../db.js";
import { asyncHandler, AppError } from "../middleware/error-handler.js";
import { requirePermission } from "../middleware/session.js";
import { audit } from "../lib/audit.js";
import { acquireSuppressionLock } from "../lib/recipient-lock.js";
import { ok, okPage, searchParam, skipTake } from "../lib/http.js";
import { toSuppressionDto } from "../lib/serialize.js";
import { IdSchema, PaginationQuerySchema, SuppressionInputSchema, SuppressionReasonSchema } from "../../shared/types.js";

const router = Router();

router.get(
  "/",
  requirePermission("suppressions.view"),
  asyncHandler(async (req, res) => {
    const { page, pageSize } = PaginationQuerySchema.parse(req.query);
    const search = searchParam(req.query.search);
    const reason = SuppressionReasonSchema.optional().parse(searchParam(req.query.reason));
    const where: Prisma.SuppressionEntryWhereInput = {
      ...(search ? { email: { contains: search, mode: "insensitive" } } : {}),
      ...(reason ? { reason } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.suppressionEntry.findMany({ where, orderBy: { createdAt: "desc" }, ...skipTake(page, pageSize) }),
      prisma.suppressionEntry.count({ where }),
    ]);
    okPage(res, rows.map(toSuppressionDto), page, pageSize, total);
  })
);

router.post(
  "/",
  requirePermission("suppressions.add"),
  asyncHandler(async (req, res) => {
    const input = SuppressionInputSchema.parse(req.body);
    const entry = await prisma.$transaction(async (tx) => {
      await acquireSuppressionLock(tx, input.email);
      const existing = await tx.suppressionEntry.findUnique({ where: { email: input.email } });
      if (existing) throw AppError.conflict("DUPLICATE", "This address is already on the suppression list.");
      const created = await tx.suppressionEntry.create({
        data: {
          email: input.email,
          reason: input.reason,
          source: `manual:${req.user!.name}`,
          metadata: input.note ? { note: input.note } : {},
        },
      });
      await audit(
        req,
        { action: "suppression.add", entityType: "SuppressionEntry", entityId: created.id, metadata: { email: created.email, reason: created.reason } },
        tx
      );
      return created;
    });
    ok(res, toSuppressionDto(entry), 201);
  })
);

// Founders only: re-enables email to an address.
// Serializes under the global email suppression lock so a concurrent opt-out or hard bounce
// cannot be silently defeated. High-trust compliance suppressions (UNSUBSCRIBE, SPAM_COMPLAINT,
// HARD_BOUNCE) require explicit `?confirmReenable=true`.
const COMPLIANCE_SUPPRESSION_REASONS = new Set(["UNSUBSCRIBE", "SPAM_COMPLAINT", "HARD_BOUNCE"]);

router.delete(
  "/:id",
  requirePermission("suppressions.remove"),
  asyncHandler(async (req, res) => {
    const id = IdSchema.parse(req.params.id);
    const confirmReenable = req.query.confirmReenable === "true";

    const entry = await prisma.$transaction(async (tx) => {
      const target = await tx.suppressionEntry.findUnique({ where: { id } });
      if (!target) throw AppError.notFound("Suppression entry not found.");

      await acquireSuppressionLock(tx, target.email);

      // Re-read inside the lock to ensure we evaluate the latest state for this exact row.
      const fresh = await tx.suppressionEntry.findUnique({ where: { id } });
      if (!fresh) throw AppError.notFound("Suppression entry not found.");

      if (COMPLIANCE_SUPPRESSION_REASONS.has(fresh.reason) && !confirmReenable) {
        throw AppError.conflict(
          "COMPLIANCE_SUPPRESSION_PROTECTED",
          `Cannot remove ${fresh.reason} suppression without explicit confirmation (?confirmReenable=true).`
        );
      }

      const deleted = await tx.suppressionEntry.delete({ where: { id: fresh.id } });
      await audit(
        req,
        {
          action: "suppression.remove",
          entityType: "SuppressionEntry",
          entityId: id,
          metadata: { email: deleted.email, reason: deleted.reason, confirmReenable },
        },
        tx
      );
      return deleted;
    });

    ok(res, { id: entry.id });
  })
);

export default router;

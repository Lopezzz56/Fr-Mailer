// Analytics routes: Template comparison, attribution, and performance insights
import { Router } from "express";
import { asyncHandler } from "../middleware/error-handler.js";
import { requirePermission } from "../middleware/session.js";
import { ok } from "../lib/http.js";
import { getCampaignAnalytics, getWorkspaceTemplateAnalytics } from "../services/analytics-service.js";
import { IdSchema, TemplateAnalyticsQuerySchema } from "../../shared/types.js";
import prisma from "../db.js";
import { assertTemplateAccessible } from "../lib/resource-visibility.js";
import { AppError } from "../middleware/error-handler.js";
import type { SessionUser } from "../../shared/auth.js";

const router = Router();

async function assertCampaignAnalyticsAccess(campaignId: string, user: SessionUser): Promise<void> {
  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: {
      id: true,
      createdById: true,
      collaborators: { select: { userId: true, role: true } },
    },
  });
  if (!campaign) throw AppError.notFound("CAMPAIGN_NOT_FOUND", "Campaign not found.");
  if (user.role === "FOUNDER" || user.role === "FOUNDER_OFFICE") return;
  if (campaign.createdById === user.id) return;
  if (campaign.collaborators.some((c) => c.userId === user.id)) return;
  throw AppError.forbidden("CAMPAIGN_ACCESS_DENIED", "You do not have access to this campaign.");
}

router.get(
  "/templates",
  requirePermission("templates.view"),
  asyncHandler(async (req, res) => {
    const query = TemplateAnalyticsQuerySchema.parse(req.query);
    if (query.templateId) {
      const template = await prisma.template.findUnique({ where: { id: query.templateId } });
      assertTemplateAccessible(template, req.user!);
    }
    const data = await getWorkspaceTemplateAnalytics(req.user!.id, query, req.user!.role);
    ok(res, data);
  })
);

router.get(
  "/campaigns/:id",
  requirePermission("campaigns.view"),
  asyncHandler(async (req, res) => {
    const id = IdSchema.parse(req.params.id);
    await assertCampaignAnalyticsAccess(id, req.user!);
    const data = await getCampaignAnalytics(id);
    ok(res, data);
  })
);

export default router;

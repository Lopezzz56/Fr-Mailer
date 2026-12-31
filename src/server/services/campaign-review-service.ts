// Campaign review & approval reliability service (campaign-scoped reviewer access).
// Exposes ONLY the audience and templates attached to the campaign being reviewed,
// never unrelated contact lists or private templates.
import prisma from "../db.js";
import { AppError } from "../middleware/error-handler.js";
import {
  extractMergeFields,
  parseToken,
  renderEmail,
  resolveValue,
  validateTemplate,
  contactMergeData,
  type TemplateParts,
} from "../../shared/merge.js";
import {
  getLatestSnapshotForCampaign,
  getSnapshotAudiencePage,
  getSnapshotFirstRecipientForPreview,
} from "./campaign-review-snapshot.js";

export type RecipientPersonalizationStatus = "READY" | "FALLBACK" | "MISSING";

export interface RecipientPersonalizationCheck {
  status: RecipientPersonalizationStatus;
  missingFields: string[];
  fallbackFields: string[];
  unresolvedPlaceholders: string[];
  effectiveGreeting: string;
}

export interface ReviewAudienceItem {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  title: string | null;
  customFields: Record<string, string>;
  personalizationStatus: RecipientPersonalizationStatus;
  missingFields: string[];
  fallbackFields: string[];
  unresolvedPlaceholders: string[];
  effectiveGreeting: string;
  suppressed: boolean;
  suppressionReason: string | null;
}

export interface ReviewPersonalizationSummary {
  total: number;
  fullyPersonalized: number;
  usingFallback: number;
  missingRequired: number;
  unresolvedPlaceholders: number;
  suppressed: number;
  invalidTemplateVariables: string[];
}

export interface ReviewAudienceResult {
  campaignId: string;
  audienceName: string;
  audienceId: string;
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  summary: ReviewPersonalizationSummary;
  items: ReviewAudienceItem[];
}

export interface ReviewTemplateItem {
  id: string;
  name: string;
  version: number;
  scope: string;
  role: string;
  subject: string;
  bodyHtml: string;
  bodyText: string | null;
  placeholders: Array<{ name: string; fallback?: string; required: boolean }>;
  validationErrors: string[];
  samplePreview?: {
    recipientEmail: string;
    subject: string;
    html: string;
    text: string;
    missingFields: string[];
  };
}

const TOKEN_RE = /\{\{([^{}]*)\}\}/g;

function asStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== null && v !== undefined) out[k] = String(v);
  }
  return out;
}

/**
 * Inspects how a template's placeholders resolve for one recipient.
 * Distinguishes genuinely personalized values from fallback defaults so reviewers
 * never mistake a fallback greeting ("Dear Panjim Inn Team,") for a populated name.
 */
export function analyzeRecipientPersonalization(
  parts: TemplateParts,
  contact: {
    email: string;
    firstName?: string | null;
    lastName?: string | null;
    company?: string | null;
    title?: string | null;
    phone?: string | null;
    hotelSegment?: string | null;
    contactPersona?: string | null;
    customFields?: unknown;
  }
): RecipientPersonalizationCheck {
  const data = contactMergeData(contact);
  const rendered = renderEmail(parts, data);
  const fallbackFields = new Set<string>();

  for (const text of [parts.subject, parts.bodyHtml, parts.bodyText ?? ""]) {
    for (const match of text.matchAll(TOKEN_RE)) {
      const token = parseToken(match[1]!);
      if (!token) continue;
      if (token.fallback !== undefined) {
        const hasRealValue = token.fieldChain.some((f) => resolveValue(data, f) !== undefined);
        if (!hasRealValue) {
          fallbackFields.add(token.name);
        }
      }
      // greetingLine uses a synthetic fallback ("Dear <Company> Team,") when firstName is missing
      if (token.name === "greetingLine" && !resolveValue(data, "firstName")) {
        fallbackFields.add("firstName");
      }
    }
  }

  const missingFields = [...rendered.missingFields];
  const unresolvedMatches = `${rendered.subject}\n${rendered.text}`.match(/\{\{[^{}]*\}\}/g) ?? [];
  const unresolvedPlaceholders = [...new Set(unresolvedMatches)];

  let status: RecipientPersonalizationStatus = "READY";
  if (missingFields.length > 0 || unresolvedPlaceholders.length > 0) {
    status = "MISSING";
  } else if (fallbackFields.size > 0) {
    status = "FALLBACK";
  }

  return {
    status,
    missingFields,
    fallbackFields: [...fallbackFields],
    unresolvedPlaceholders,
    effectiveGreeting: String(data.greetingLine ?? ""),
  };
}

export async function getCampaignReviewTemplates(campaignId: string): Promise<{
  campaignId: string;
  templates: ReviewTemplateItem[];
}> {
  const snapshot = await getLatestSnapshotForCampaign(campaignId, ["ACTIVE", "APPROVED"]);
  if (snapshot) {
    const cfg = snapshot.templateConfig;
    const byId = new Map<string, ReviewTemplateItem>();
    const sampleRecipient = await getSnapshotFirstRecipientForPreview(snapshot.id);

    const registerFrozen = (
      t: { id: string; name: string; version: number; subject: string; bodyHtml: string; bodyText: string | null },
      role: string
    ) => {
      if (byId.has(t.id)) {
        const existing = byId.get(t.id)!;
        if (!existing.role.includes(role)) existing.role = `${existing.role}, ${role}`;
        return;
      }
      const parts: TemplateParts = { subject: t.subject, bodyHtml: t.bodyHtml, bodyText: t.bodyText };
      const samplePreview = sampleRecipient
        ? (() => {
            const rendered = renderEmail(
              parts,
              contactMergeData({
                email: sampleRecipient.email,
                firstName: sampleRecipient.firstName,
                lastName: sampleRecipient.lastName,
                company: sampleRecipient.company,
                title: sampleRecipient.title,
                phone: sampleRecipient.phone,
                hotelSegment: sampleRecipient.hotelSegment,
                contactPersona: sampleRecipient.contactPersona,
                customFields: sampleRecipient.referencedCustomFields ?? {},
              })
            );
            return {
              recipientEmail: sampleRecipient.email,
              subject: rendered.subject,
              html: rendered.html,
              text: rendered.text,
              missingFields: rendered.missingFields,
            };
          })()
        : undefined;

      byId.set(t.id, {
        id: t.id,
        name: t.name,
        version: t.version,
        scope: "SNAPSHOT",
        role,
        subject: t.subject,
        bodyHtml: t.bodyHtml,
        bodyText: t.bodyText,
        placeholders: extractMergeFields(parts),
        validationErrors: validateTemplate(parts),
        samplePreview,
      });
    };

    if (cfg.sequenceSteps.length > 0) {
      for (const st of cfg.sequenceSteps) {
        registerFrozen(
          {
            id: st.templateId,
            name: st.templateName,
            version: st.templateVersion,
            subject: st.subject,
            bodyHtml: st.bodyHtml,
            bodyText: st.bodyText,
          },
          st.stepIndex === 0 ? "Step 0 (Main)" : `Follow-up ${st.stepIndex}`
        );
      }
    }
    for (const t of cfg.templates) {
      registerFrozen(t, t.isFallback ? "Fallback" : "Eligible");
    }

    return {
      campaignId,
      templates: [...byId.values()],
    };
  }

  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: {
      template: true,
      contactList: {
        include: {
          members: {
            take: 1,
            include: { contact: true },
            orderBy: { addedAt: "asc" },
          },
        },
      },
      campaignTemplates: { include: { template: true }, orderBy: { priority: "asc" } },
      sequenceSteps: { include: { template: true }, orderBy: { stepIndex: "asc" } },
    },
  });
  if (!campaign) {
    throw AppError.notFound("CAMPAIGN_NOT_FOUND", "That campaign no longer exists.");
  }

  const sampleContact = campaign.contactList.members[0]?.contact ?? null;
  const byId = new Map<string, ReviewTemplateItem>();

  const register = (t: typeof campaign.template, role: string) => {
    if (byId.has(t.id)) {
      const existing = byId.get(t.id)!;
      if (!existing.role.includes(role)) existing.role = `${existing.role}, ${role}`;
      return;
    }
    const parts: TemplateParts = {
      subject: t.subject,
      bodyHtml: t.bodyHtml,
      bodyText: t.bodyText,
    };
    const placeholders = extractMergeFields(parts);
    const validationErrors = validateTemplate(parts);
    const samplePreview = sampleContact
      ? (() => {
          const rendered = renderEmail(parts, contactMergeData(sampleContact));
          return {
            recipientEmail: sampleContact.email,
            subject: rendered.subject,
            html: rendered.html,
            text: rendered.text,
            missingFields: rendered.missingFields,
          };
        })()
      : undefined;

    byId.set(t.id, {
      id: t.id,
      name: t.name,
      version: t.version,
      scope: t.scope,
      role,
      subject: t.subject,
      bodyHtml: t.bodyHtml,
      bodyText: t.bodyText,
      placeholders,
      validationErrors,
      samplePreview,
    });
  };

  if (campaign.sequenceSteps.length > 0) {
    for (const st of campaign.sequenceSteps) {
      register(st.template, st.stepIndex === 0 ? "Step 0 (Main)" : `Follow-up ${st.stepIndex}`);
    }
  } else {
    register(campaign.template, "Main template");
  }
  for (const ct of campaign.campaignTemplates) {
    register(ct.template, ct.isFallback ? "Fallback" : "Eligible");
  }

  return {
    campaignId: campaign.id,
    templates: [...byId.values()],
  };
}

export async function getCampaignReviewAudience(
  campaignId: string,
  opts: {
    page?: number;
    pageSize?: number;
    search?: string;
    filter?: "all" | "ready" | "fallback" | "missing" | "suppressed";
  } = {}
): Promise<ReviewAudienceResult> {
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, opts.pageSize ?? 25));
  const search = (opts.search ?? "").trim().toLowerCase();
  const filter = opts.filter ?? "all";

  // Serve snapshot-backed audience for ACTIVE or APPROVED snapshots (no full live contact scan)
  const snapshot = await getLatestSnapshotForCampaign(campaignId, ["ACTIVE", "APPROVED"]);
  if (snapshot) {
    const campaignMeta = await prisma.campaign.findUnique({
      where: { id: campaignId },
      select: { id: true, contactList: { select: { id: true, name: true } } },
    });
    if (!campaignMeta) {
      throw AppError.notFound("CAMPAIGN_NOT_FOUND", "That campaign no longer exists.");
    }

    // Dynamic compliance stays LIVE: query active suppressions for this snapshot's recipients
    const now = new Date();
    const liveSuppressedRows = await prisma.$queryRaw<Array<{ email: string; reason: string }>>`
      SELECT lower(s."email"::text) AS "email", s."reason"::text AS "reason"
      FROM "suppression_entries" s
      INNER JOIN "campaign_review_recipients" r
        ON lower(r."email"::text) = lower(s."email"::text)
       AND r."snapshotId" = ${snapshot.id}
      WHERE s."expiresAt" IS NULL OR s."expiresAt" > ${now}
    `;
    const suppressionMap = new Map(liveSuppressedRows.map((s) => [s.email, s.reason]));

    const paged = await getSnapshotAudiencePage(snapshot.id, {
      page,
      pageSize,
      search,
      filter,
      suppressedEmails: [...suppressionMap.keys()],
    });

    const baseSummary = snapshot.summary ?? {
      total: paged.total,
      fullyPersonalized: 0,
      usingFallback: 0,
      missingRequired: 0,
      unresolvedPlaceholders: 0,
      suppressed: 0,
      invalidTemplateVariables: [],
    };

    return {
      campaignId: campaignMeta.id,
      audienceId: campaignMeta.contactList.id,
      audienceName: campaignMeta.contactList.name,
      total: paged.total,
      page: paged.page,
      pageSize: paged.pageSize,
      totalPages: paged.totalPages,
      summary: {
        ...baseSummary,
        suppressed: suppressionMap.size,
      },
      items: paged.items.map((item) => {
        const supReason = suppressionMap.get(item.email.toLowerCase()) ?? null;
        return {
          id: item.contactId ?? item.id,
          email: item.email,
          firstName: item.firstName,
          lastName: item.lastName,
          company: item.company,
          title: item.title,
          customFields: {},
          personalizationStatus: item.personalizationStatus,
          missingFields: item.missingFields,
          fallbackFields: item.fallbackFields,
          unresolvedPlaceholders: item.unresolvedPlaceholders,
          effectiveGreeting: item.effectiveGreeting,
          suppressed: supReason !== null,
          suppressionReason: supReason,
        };
      }),
    };
  }

  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: {
      template: true,
      sequenceSteps: { include: { template: true }, orderBy: { stepIndex: "asc" } },
      contactList: {
        include: {
          members: {
            include: { contact: true },
            orderBy: { addedAt: "asc" },
          },
        },
      },
    },
  });
  if (!campaign) {
    throw AppError.notFound("CAMPAIGN_NOT_FOUND", "That campaign no longer exists.");
  }

  // Use Step 0 template when configured, otherwise the primary campaign template
  const primaryTemplate =
    campaign.sequenceSteps.find((s) => s.stepIndex === 0)?.template ?? campaign.template;
  const parts: TemplateParts = {
    subject: primaryTemplate.subject,
    bodyHtml: primaryTemplate.bodyHtml,
    bodyText: primaryTemplate.bodyText,
  };
  const invalidTemplateVariables = validateTemplate(parts);

  const contacts = campaign.contactList.members.map((m) => m.contact);
  const emails = contacts.map((c) => c.email.toLowerCase());
  const now = new Date();
  const suppressions = emails.length
    ? await prisma.suppressionEntry.findMany({
        where: {
          email: { in: emails },
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
        select: { email: true, reason: true },
      })
    : [];
  const suppressionMap = new Map(suppressions.map((s) => [s.email.toLowerCase(), s.reason]));

  const summary: ReviewPersonalizationSummary = {
    total: contacts.length,
    fullyPersonalized: 0,
    usingFallback: 0,
    missingRequired: 0,
    unresolvedPlaceholders: 0,
    suppressed: 0,
    invalidTemplateVariables,
  };

  const evaluated: ReviewAudienceItem[] = contacts.map((c) => {
    const check = analyzeRecipientPersonalization(parts, c);
    const supReason = suppressionMap.get(c.email.toLowerCase()) ?? null;
    const suppressed = supReason !== null;

    if (suppressed) summary.suppressed++;
    if (check.status === "READY") summary.fullyPersonalized++;
    if (check.status === "FALLBACK") summary.usingFallback++;
    if (check.status === "MISSING") summary.missingRequired++;
    if (check.unresolvedPlaceholders.length > 0) summary.unresolvedPlaceholders++;

    return {
      id: c.id,
      email: c.email,
      firstName: c.firstName,
      lastName: c.lastName,
      company: c.company,
      title: c.title,
      customFields: asStringRecord(c.customFields),
      personalizationStatus: check.status,
      missingFields: check.missingFields,
      fallbackFields: check.fallbackFields,
      unresolvedPlaceholders: check.unresolvedPlaceholders,
      effectiveGreeting: check.effectiveGreeting,
      suppressed,
      suppressionReason: supReason,
    };
  });

  const filtered = evaluated.filter((item) => {
    if (filter === "ready" && item.personalizationStatus !== "READY") return false;
    if (filter === "fallback" && item.personalizationStatus !== "FALLBACK") return false;
    if (filter === "missing" && item.personalizationStatus !== "MISSING") return false;
    if (filter === "suppressed" && !item.suppressed) return false;
    if (search) {
      const hay = [
        item.email,
        item.firstName ?? "",
        item.lastName ?? "",
        item.company ?? "",
        item.title ?? "",
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const items = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

  return {
    campaignId: campaign.id,
    audienceId: campaign.contactList.id,
    audienceName: campaign.contactList.name,
    total: filtered.length,
    page: safePage,
    pageSize,
    totalPages,
    summary,
    items,
  };
}

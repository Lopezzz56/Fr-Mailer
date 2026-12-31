// Campaign lifecycle & business rules.
//
//   DRAFT ──request──▶ PENDING_APPROVAL ──approve (founder)──▶ APPROVED ──start──▶ SENDING ⇄ PAUSED ──▶ COMPLETED
//     ▲                       │ withdraw / request changes                                  │
//     └───────────────────────┘                                   cancel (any non-final) ──▶ CANCELLED
//
// Approval re-checks every recipient, then freezes one Send row per recipient with the exact
// rendered message (footer included). From then on, template edits can't change what goes out.
import crypto from "crypto";
import type { Prisma } from "@prisma/client";
import type { Request } from "express";
import prisma from "../db.js";
import { AppError } from "../middleware/error-handler.js";
import { audit } from "../lib/audit.js";
import { liveSendingBlocker } from "../config.js";
import { contactMergeData, htmlToText, renderEmail, validateTemplate, type TemplateParts } from "../../shared/merge.js";
import { FOUNDER_SELF_APPROVAL_ALLOWED } from "../../shared/auth.js";
import { z } from "zod";
import {
  CampaignAutomationModeSchema,
  CampaignInputSchema,
  SUPPRESSION_REASON_LABELS,
  type CampaignReviewDto,
  type CampaignStatus,
} from "../../shared/types.js";
import { getTransport, messageIdDomain } from "./mailer.js";
import { revalidateSendAuthority, resolveAndValidateCampaignSender } from "./sender-identity.js";
import { unsubscribeHeaders, unsubscribeUrl, withFooter } from "./unsubscribe.js";

import {
  detectCampaignAssignmentMode,
  resolveCampaignTemplateForStep,
  type EligibleTemplate,
  type SelectionRule,
  type SequenceStepTemplateEntry,
} from "./template-selection.js";
import { initializeRecipientStates } from "./sequence-service.js";
import { buildApprovedSequenceSnapshot, updateSnapshotScheduleConfig } from "./sequence-snapshot.js";
import { acquireRecipientLock } from "../lib/recipient-lock.js";
import { hashString, screenCampaignRecipients } from "./recipient-screening.js";
import { enqueueContactVerification, isVerificationStale } from "./email-verification.js";
import {
  CampaignScheduleConfigSchema,
  DEFAULT_ALLOWED_DAYS,
  calculateStepScheduledTime,
  isAfterEndDate,
  type CampaignScheduleConfig,
} from "../../shared/scheduling.js";
import { downloadTemplateAttachment, storedAttachments, type StoredTemplateAttachment } from "./template-storage.js";
import {
  acquireSnapshotLock,
  buildSnapshotRecipientRow,
  canonicalJson,
  createAndFinalizeReviewSnapshot,
  getCampaignReferencedCustomFieldKeys,
  getLatestSnapshotForCampaign,
  getSnapshotRecipientsForApproval,
  iterateSnapshotRecipientBatches,
  transitionSnapshotStatus,
  withdrawActiveSnapshotForCampaign,
  type SnapshotConfigInput,
  type SnapshotCreateHooks,
  type SnapshotRecipientRowInput,
} from "./campaign-review-snapshot.js";

type Tx = Prisma.TransactionClient;

export function contentHash(parts: TemplateParts, attachments: StoredTemplateAttachment[] = []): string {
  return crypto.createHash("sha256").update(JSON.stringify([
    parts.subject,
    parts.bodyHtml,
    parts.bodyText ?? "",
    attachments.map(({ id, name, contentType, size }) => [id, name, contentType, size]),
  ])).digest("hex").slice(0, 16);
}

export function multiTemplateContentHash(templates: EligibleTemplate[], rules: SelectionRule[] = [], overridesCount = 0): string {
  if (templates.length === 1 && rules.length === 0 && overridesCount === 0) {
    const t = templates[0]!;
    return contentHash({ subject: t.subject, bodyHtml: t.bodyHtml, bodyText: t.bodyText }, t.attachments ?? []);
  }
  const parts = templates.map((t) => [
    t.id, t.version, t.subject, t.bodyHtml, t.bodyText ?? "", t.isFallback ? 1 : 0,
    (t.attachments ?? []).map(({ id, name, contentType, size }) => [id, name, contentType, size]),
  ]);
  const ruleParts = rules.map((r) => [r.id, r.priority, r.templateId, r.hotelSegment ?? "", r.contactPersona ?? "", r.requiresVerified ? 1 : 0, r.minConfidence ?? 0, r.city ?? ""]);
  return crypto.createHash("sha256").update(JSON.stringify([parts, ruleParts, overridesCount])).digest("hex").slice(0, 16);
}

async function getCampaignOr404(id: string, db: Tx | typeof prisma = prisma) {
  const campaign = await db.campaign.findUnique({
    where: { id },
    include: {
      template: true,
      campaignTemplates: { include: { template: true }, orderBy: { priority: "asc" } },
      rules: { include: { template: true }, orderBy: { priority: "asc" } },
      recipientOverrides: { include: { template: true } },
      sequenceSteps: { include: { template: true }, orderBy: { stepIndex: "asc" } },
    },
  });
  if (!campaign) throw AppError.notFound("CAMPAIGN_NOT_FOUND", "That campaign no longer exists.");
  return campaign;
}

/** Atomic status transition: fails if another request changed the status first */
async function transition(db: Tx | typeof prisma, id: string, from: CampaignStatus[], data: Prisma.CampaignUncheckedUpdateManyInput, conflictMessage: string) {
  const result = await db.campaign.updateMany({ where: { id, status: { in: from } }, data });
  if (result.count !== 1) throw AppError.conflict("INVALID_STATUS", conflictMessage);
}

// ---------------------------------------------------------------------------
// Review (live check against the current templates, rules and list)
// ---------------------------------------------------------------------------

interface ReadyRecipient {
  contactId: string;
  email: string;
  rendered: ReturnType<typeof renderEmail>;
  templateId: string;
  templateVersion: number;
  attachments: StoredTemplateAttachment[];
  templateName: string;
  assignmentSource: "SEQUENCE" | "OVERRIDE" | "RULE" | "FALLBACK";
  assignmentReason: string;
  isCustom?: boolean;
}

interface SkippedRecipient {
  contactId: string;
  email: string;
  reason: string;
  templateId?: string;
  templateVersion?: number;
  assignmentReason?: string;
}

interface ReviewWork {
  review: CampaignReviewDto & { contentHash: string };
  ready: ReadyRecipient[];
  skipped: SkippedRecipient[];
}

export interface CampaignEvaluationContext {
  campaign: Awaited<ReturnType<typeof getCampaignOr404>>;
  eligibleTemplates: EligibleTemplate[];
  defaultTemplateEntry: EligibleTemplate;
  rules: SelectionRule[];
  assignmentMode: ReturnType<typeof detectCampaignAssignmentMode>;
  sequenceStepEntries: SequenceStepTemplateEntry[];
  overridesMap: Map<string, { contactId: string; templateId: string; reason: string | null }>;
  customOverridesMap: Map<string, Awaited<ReturnType<typeof getCampaignOr404>>["recipientOverrides"][number]>;
  members: Array<any>;
  suppressedBy: Map<string, keyof typeof SUPPRESSION_REASON_LABELS>;
  bouncedEmails: Set<string>;
}

/**
 * Loads all inputs needed for deterministic recipient evaluation and snapshot fingerprinting.
 * Reused by both `buildReview()` and immutable snapshot creation (single source of truth).
 */
export async function loadCampaignEvaluationContext(
  campaignId: string,
  db: Tx | typeof prisma = prisma
): Promise<CampaignEvaluationContext> {
  const campaign = await getCampaignOr404(campaignId, db);

  const eligibleTemplates: EligibleTemplate[] = campaign.campaignTemplates.length
    ? campaign.campaignTemplates.map((ct) => ({
        id: ct.template.id,
        name: ct.template.name,
        subject: ct.template.subject,
        bodyHtml: ct.template.bodyHtml,
        bodyText: ct.template.bodyText,
        version: ct.template.version,
        attachments: storedAttachments(ct.template.attachments),
        isFallback: ct.isFallback,
      }))
    : [
        {
          id: campaign.template.id,
          name: campaign.template.name,
          subject: campaign.template.subject,
          bodyHtml: campaign.template.bodyHtml,
          bodyText: campaign.template.bodyText,
          version: campaign.template.version,
          attachments: storedAttachments(campaign.template.attachments),
          isFallback: true,
        },
      ];

  const rules: SelectionRule[] = campaign.rules.map((r) => ({
    id: r.id,
    templateId: r.templateId,
    priority: r.priority,
    hotelSegment: r.hotelSegment,
    contactPersona: r.contactPersona,
    requiresVerified: r.requiresVerified,
    minConfidence: r.minConfidence,
    city: r.city,
    description: r.description,
  }));

  const overridesMap = new Map(
    campaign.recipientOverrides.map((o) => [o.contactId, { contactId: o.contactId, templateId: o.templateId, reason: o.reason }])
  );
  const customOverridesMap = new Map(campaign.recipientOverrides.map((o) => [o.contactId, o]));

  const members = await db.listMembership.findMany({
    where: { contactListId: campaign.contactListId },
    include: { contact: true },
    orderBy: { addedAt: "asc" },
  });
  const emails = members.map((m) => m.contact.email);
  const [suppressions, bouncedSends] = await Promise.all([
    emails.length ? db.suppressionEntry.findMany({ where: { email: { in: emails } } }) : Promise.resolve([]),
    emails.length
      ? db.send.findMany({
          where: { email: { in: emails }, bouncedAt: { not: null } },
          select: { email: true },
          distinct: ["email"],
        })
      : Promise.resolve([]),
  ]);
  const suppressedBy = new Map(
    suppressions.filter((s) => !s.expiresAt || s.expiresAt > new Date()).map((s) => [s.email.toLowerCase(), s.reason])
  );
  const bouncedEmails = new Set(bouncedSends.map((b) => b.email.toLowerCase()));

  const assignmentMode = detectCampaignAssignmentMode(rules);
  const sequenceStepEntries: SequenceStepTemplateEntry[] = campaign.sequenceSteps.map((st) => ({
    stepIndex: st.stepIndex,
    templateId: st.templateId,
    template: st.template
      ? {
          id: st.template.id,
          name: st.template.name,
          subject: st.template.subject,
          bodyHtml: st.template.bodyHtml,
          bodyText: st.template.bodyText,
          version: st.template.version,
          attachments: storedAttachments(st.template.attachments),
          isFallback: false,
        }
      : null,
    purpose: st.purpose,
    delayDays: st.delayDays,
    delayBusinessDaysOnly: st.delayBusinessDaysOnly,
  }));

  const defaultTemplateEntry: EligibleTemplate = {
    id: campaign.template.id,
    name: campaign.template.name,
    subject: campaign.template.subject,
    bodyHtml: campaign.template.bodyHtml,
    bodyText: campaign.template.bodyText,
    version: campaign.template.version,
    attachments: storedAttachments(campaign.template.attachments),
    isFallback: true,
  };

  return {
    campaign,
    eligibleTemplates,
    defaultTemplateEntry,
    rules,
    assignmentMode,
    sequenceStepEntries,
    overridesMap,
    customOverridesMap,
    members,
    suppressedBy,
    bouncedEmails,
  };
}

export function contextToSnapshotConfigInput(ctx: CampaignEvaluationContext): SnapshotConfigInput {
  return {
    campaignId: ctx.campaign.id,
    outreachType: ctx.campaign.outreachType,
    templateId: ctx.campaign.templateId,
    contactListId: ctx.campaign.contactListId,
    assignmentMode: ctx.assignmentMode,
    deliverySettings: {
      fromName: ctx.campaign.fromName,
      fromEmail: ctx.campaign.fromEmail ?? null,
      replyTo: ctx.campaign.replyTo ?? null,
      mailboxId: ctx.campaign.mailboxId ?? null,
      outreachIdentityId: ctx.campaign.outreachIdentityId ?? null,
      sendRatePerMinute: ctx.campaign.sendRatePerMinute,
      automationMode: ctx.campaign.automationMode,
      scheduleConfig: ctx.campaign.scheduleConfig ?? null,
    },
    eligibleTemplates: ctx.eligibleTemplates,
    sequenceSteps: ctx.campaign.sequenceSteps.map((st) => ({
      stepIndex: st.stepIndex,
      templateId: st.templateId,
      subjectMode: st.subjectMode,
      customSubject: st.customSubject,
      delayDays: st.delayDays,
      delayBusinessDaysOnly: st.delayBusinessDaysOnly,
      purpose: st.purpose,
      template: st.template
        ? {
            id: st.template.id,
            name: st.template.name,
            version: st.template.version,
            subject: st.template.subject,
            bodyHtml: st.template.bodyHtml,
            bodyText: st.template.bodyText,
            attachments: st.template.attachments,
          }
        : null,
    })),
    rules: ctx.rules,
    overrides: ctx.campaign.recipientOverrides.map((o) => ({
      contactId: o.contactId,
      templateId: o.templateId,
      isCustom: o.isCustom,
      customSubject: o.customSubject,
      customBodyHtml: o.customBodyHtml,
      customBodyText: o.customBodyText,
      reason: o.reason,
    })),
    members: ctx.members,
    suppressedByEmail: ctx.suppressedBy,
    bouncedEmails: ctx.bouncedEmails,
    isVerificationStaleFn: isVerificationStale,
  };
}

/**
 * Evaluates Step 0 template selection and rendering for a single contact using
 * the exact same dispatch template-selection engine and override rules.
 */
export function evaluateRecipientStep0(ctx: CampaignEvaluationContext, contact: any) {
  const selection = resolveCampaignTemplateForStep({
    mode: ctx.assignmentMode,
    sequenceStep: 0,
    defaultTemplateId: ctx.campaign.templateId,
    defaultTemplate: ctx.defaultTemplateEntry,
    eligibleTemplates: ctx.eligibleTemplates,
    sequenceSteps: ctx.sequenceStepEntries,
    rules: ctx.rules,
    overrides: ctx.overridesMap,
    recipient: {
      id: contact.id,
      email: contact.email,
      firstName: contact.firstName,
      lastName: contact.lastName,
      company: contact.company,
      title: contact.title,
      hotelSegment: contact.hotelSegment,
      hotelSegmentConfidence: contact.hotelSegmentConfidence,
      hotelSegmentStatus: contact.hotelSegmentStatus,
      contactPersona: contact.contactPersona,
      contactPersonaConfidence: contact.contactPersonaConfidence,
      contactPersonaStatus: contact.contactPersonaStatus,
      customFields:
        typeof contact.customFields === "object" && contact.customFields !== null
          ? (contact.customFields as Record<string, string>)
          : {},
    },
  });

  const customOverride = ctx.customOverridesMap.get(contact.id);
  let rendered: ReturnType<typeof renderEmail>;
  let targetTemplateId = selection.templateId;
  let targetTemplateVersion = selection.template.version;
  let targetTemplateName = selection.templateName;
  let targetTemplateParts: TemplateParts = {
    subject: selection.template.subject,
    bodyHtml: selection.template.bodyHtml,
    bodyText: selection.template.bodyText,
  };
  let targetAttachments = selection.template.attachments ?? [];
  let assignmentSource = selection.assignmentSource;
  let assignmentReason = selection.explanation;
  let isCustom = false;

  if (customOverride && customOverride.isCustom && customOverride.customSubject && customOverride.customBodyHtml) {
    rendered = {
      subject: customOverride.customSubject,
      html: customOverride.customBodyHtml,
      text: customOverride.customBodyText || htmlToText(customOverride.customBodyHtml),
      missingFields: [],
    };
    targetTemplateParts = {
      subject: customOverride.customSubject,
      bodyHtml: customOverride.customBodyHtml,
      bodyText: customOverride.customBodyText || htmlToText(customOverride.customBodyHtml),
    };
    assignmentSource = "OVERRIDE";
    assignmentReason = customOverride.reason || "Customized by user";
    isCustom = true;
    if (customOverride.template) {
      targetTemplateId = customOverride.template.id;
      targetTemplateVersion = customOverride.template.version;
      targetTemplateName = customOverride.template.name;
      targetAttachments = storedAttachments(customOverride.template.attachments);
    }
  } else {
    rendered = renderEmail(targetTemplateParts, contactMergeData(contact));
  }

  return {
    rendered,
    templateId: targetTemplateId,
    templateVersion: targetTemplateVersion,
    templateName: targetTemplateName,
    templateParts: targetTemplateParts,
    attachments: targetAttachments,
    assignmentSource,
    assignmentReason,
    isCustom,
  };
}

export async function buildReview(campaignId: string, db: Tx | typeof prisma = prisma, sampleSize = 5): Promise<ReviewWork> {
  const ctx = await loadCampaignEvaluationContext(campaignId, db);
  const {
    campaign,
    eligibleTemplates,
    defaultTemplateEntry,
    rules,
    assignmentMode,
    sequenceStepEntries,
    members,
    suppressedBy,
    bouncedEmails,
  } = ctx;

  const templateErrors: string[] = [];
  const validatedTemplateIds = new Set<string>();
  for (const t of eligibleTemplates) {
    validatedTemplateIds.add(t.id);
    const errs = validateTemplate({ subject: t.subject, bodyHtml: t.bodyHtml, bodyText: t.bodyText });
    for (const e of errs) templateErrors.push(`[${t.name}] ${e}`);
  }
  // Stage B safeguard: validate sequence structure (contiguity, duplicates, Step 0 presence)
  // AND validate EVERY configured sequenceSteps[0..N] template mapping.
  if (campaign.sequenceSteps.length > 0) {
    const seenIndexes = new Set<number>();
    const sortedSteps = [...campaign.sequenceSteps].sort((a, b) => a.stepIndex - b.stepIndex);
    for (const st of sortedSteps) {
      if (seenIndexes.has(st.stepIndex)) {
        templateErrors.push(`[Sequence] Duplicate sequence step index ${st.stepIndex}.`);
      }
      seenIndexes.add(st.stepIndex);
    }
    if (!seenIndexes.has(0)) {
      templateErrors.push("[Sequence] Missing Step 0 (main template) in sequence configuration.");
    } else {
      for (let expected = 0; expected < seenIndexes.size; expected++) {
        if (!seenIndexes.has(expected)) {
          templateErrors.push(`[Sequence] Sequence gap detected: Step ${expected} is missing.`);
          break;
        }
      }
    }
  }
  for (const st of campaign.sequenceSteps) {
    if (!st.template) {
      templateErrors.push(`[Step ${st.stepIndex}] Missing template mapping for sequence step ${st.stepIndex}.`);
      continue;
    }
    if (!validatedTemplateIds.has(st.template.id)) {
      validatedTemplateIds.add(st.template.id);
      const errs = validateTemplate({
        subject: st.template.subject,
        bodyHtml: st.template.bodyHtml,
        bodyText: st.template.bodyText,
      });
      for (const e of errs) templateErrors.push(`[Step ${st.stepIndex}: ${st.template.name}] ${e}`);
    }
  }

  const staleOrUnverified = members
    .map((m) => m.contact)
    .filter((c) => !c.emailVerificationStatus || isVerificationStale(c.emailVerifiedAt));
  if (staleOrUnverified.length > 0) {
    enqueueContactVerification(staleOrUnverified);
  }

  const step0Entry = sequenceStepEntries.find((s) => s.stepIndex === 0);
  const sequenceSummary = sequenceStepEntries.length > 0
    ? sequenceStepEntries.map((st) => ({
        stepIndex: st.stepIndex,
        label: st.stepIndex === 0 ? "Main template (Step 0)" : `Follow-up ${st.stepIndex}`,
        templateId: st.templateId,
        templateName: st.template?.name ?? "Missing template",
        templateVersion: st.template?.version ?? 0,
        delayDays: st.delayDays ?? 0,
        delayBusinessDaysOnly: st.delayBusinessDaysOnly ?? true,
        purpose: st.purpose,
      }))
    : [
        {
          stepIndex: 0,
          label: "Main template (Step 0)",
          templateId: defaultTemplateEntry.id,
          templateName: defaultTemplateEntry.name,
          templateVersion: defaultTemplateEntry.version,
          delayDays: 0,
          delayBusinessDaysOnly: true,
          purpose: "Initial Outreach",
        },
      ];

  const countsByTemplate = new Map<string, number>();
  for (const t of eligibleTemplates) countsByTemplate.set(t.id, 0);
  if (step0Entry?.template && !countsByTemplate.has(step0Entry.template.id)) {
    countsByTemplate.set(step0Entry.template.id, 0);
  }

  const work: ReviewWork = {
    review: {
      total: members.length,
      ready: 0,
      templateErrors,
      missingFields: [],
      suppressed: [],
      invalid: [],
      risky: [],
      unknown: [],
      verificationCounts: { valid: 0, invalid: 0, risky: 0, unknown: 0, pending: 0 },
      issueCount: 0,
      sample: [],
      templateBreakdown: [],
      rulesCount: rules.length,
      assignmentMode,
      sequenceSummary,
      contentHash: multiTemplateContentHash(eligibleTemplates, rules, campaign.recipientOverrides.length),
    },
    ready: [],
    skipped: [],
  };

  for (const { contact } of members) {
    const emailLower = contact.email.toLowerCase();
    const reason = suppressedBy.get(emailLower);
    if (reason) {
      const label = `Suppressed: ${SUPPRESSION_REASON_LABELS[reason]}`;
      work.review.suppressed.push({ email: contact.email, contactId: contact.id, reason: label });
      work.skipped.push({ contactId: contact.id, email: contact.email, reason: label });
      if (reason === "HARD_BOUNCE") work.review.verificationCounts!.invalid++;
      continue;
    }

    const isPendingVerification = !contact.emailVerificationStatus || isVerificationStale(contact.emailVerifiedAt);
    const vStatus = bouncedEmails.has(emailLower)
      ? "INVALID"
      : isPendingVerification
      ? "PENDING"
      : contact.emailVerificationStatus!;
    const vReason = bouncedEmails.has(emailLower)
      ? "Previous hard bounce"
      : isPendingVerification
      ? "Pending email verification (rechecking in background)"
      : (contact.emailVerificationReason ?? "Verification status unknown");

    if (vStatus === "VALID") work.review.verificationCounts!.valid++;
    else if (vStatus === "INVALID") work.review.verificationCounts!.invalid++;
    else if (vStatus === "RISKY") work.review.verificationCounts!.risky++;
    else if (vStatus === "PENDING") work.review.verificationCounts!.pending = (work.review.verificationCounts!.pending ?? 0) + 1;
    else work.review.verificationCounts!.unknown++;

    if (vStatus === "INVALID") {
      const label = `Invalid email: ${vReason}`;
      work.review.invalid!.push({ email: contact.email, contactId: contact.id, reason: vReason });
      work.skipped.push({ contactId: contact.id, email: contact.email, reason: label });
      continue;
    }
    if (vStatus === "RISKY") {
      work.review.risky!.push({ email: contact.email, contactId: contact.id, reason: vReason });
      work.review.issueCount++;
    } else if (vStatus === "UNKNOWN" || vStatus === "PENDING") {
      work.review.unknown!.push({ email: contact.email, contactId: contact.id, reason: vReason });
      work.review.issueCount++;
    }

    const step0 = evaluateRecipientStep0(ctx, contact);
    const {
      rendered,
      templateId: targetTemplateId,
      templateVersion: targetTemplateVersion,
      templateName: targetTemplateName,
      attachments: targetAttachments,
      assignmentSource,
      assignmentReason,
      isCustom,
    } = step0;

    if (rendered.missingFields.length) {
      work.review.missingFields.push({ email: contact.email, contactId: contact.id, fields: rendered.missingFields });
      work.skipped.push({
        contactId: contact.id,
        email: contact.email,
        reason: `Missing: ${rendered.missingFields.join(", ")}`,
        templateId: targetTemplateId,
        templateVersion: targetTemplateVersion,
        assignmentReason,
      });
      continue;
    }

    countsByTemplate.set(targetTemplateId, (countsByTemplate.get(targetTemplateId) ?? 0) + 1);

    work.ready.push({
      contactId: contact.id,
      email: contact.email,
      rendered,
      templateId: targetTemplateId,
      templateVersion: targetTemplateVersion,
      attachments: targetAttachments,
      templateName: targetTemplateName,
      assignmentSource,
      assignmentReason,
      isCustom,
    });
  }

  work.review.ready = work.ready.length;
  work.review.issueCount = work.review.missingFields.length + work.review.suppressed.length;

  // Stage 1: Fold deterministic per-recipient digests (BOTH ready AND skipped recipients,
  // rendered content, attachments, purpose, and skip reasons) into contentHash.
  const perRecipientPairs = [
    ...work.ready.map((r) => ({
      email: r.email.toLowerCase(),
      digest: hashString(
        JSON.stringify({
          status: "ready",
          email: r.email.toLowerCase(),
          subject: r.rendered.subject,
          html: r.rendered.html,
          text: r.rendered.text,
          attachmentIds: r.attachments.map((a) => `${a.id}:${a.size}:${a.name}`).sort(),
          purpose: campaign.outreachType,
        })
      ),
    })),
    ...work.skipped.map((s) => ({
      email: s.email.toLowerCase(),
      digest: hashString(
        JSON.stringify({
          status: "skipped",
          email: s.email.toLowerCase(),
          reason: s.reason,
          purpose: campaign.outreachType,
        })
      ),
    })),
  ].sort((a, b) => a.email.localeCompare(b.email));
  // Approval hash policy (PR #6):
  // `contentHash` (stored as `approvedSequenceSnapshot.approvalHash`) covers IMMUTABLE
  // campaign content & recipient identity ONLY: step indices, template IDs/versions/content,
  // attachments, subjectMode, customSubject, purpose, and recipient pairs.
  // Mutable operational schedule (`scheduleConfig`: timezone, initialSendAt, allowedDays,
  // preferredTime, endDate, and step timing delays) is intentionally excluded from `contentHash`
  // so post-approval start/reschedule operations can update the schedule atomically with an
  // audit log entry WITHOUT falsifying or invalidating the immutable content approval hash.
  const sequenceFingerprint = [...campaign.sequenceSteps]
    .sort((a, b) => a.stepIndex - b.stepIndex)
    .map((st) => ({
      stepIndex: st.stepIndex,
      templateId: st.templateId,
      templateVersion: st.template?.version ?? null,
      subject: st.template?.subject ?? null,
      bodyHtml: st.template?.bodyHtml ?? null,
      bodyText: st.template?.bodyText ?? null,
      attachments: storedAttachments(st.template?.attachments)
        .map((a) => `${a.id}:${a.size}:${a.name}`)
        .sort(),
      subjectMode: st.subjectMode,
      customSubject: st.customSubject,
    }));

  work.review.contentHash = hashString(
    JSON.stringify({
      base: work.review.contentHash,
      purpose: campaign.outreachType,
      sequence: sequenceFingerprint,
      recipients: perRecipientPairs,
    })
  );
  work.review.templateBreakdown = eligibleTemplates.map((t) => ({
    templateId: t.id,
    templateName: t.name,
    count: countsByTemplate.get(t.id) ?? 0,
    isFallback: Boolean(t.isFallback),
  }));

  const scheduleCfgRaw =
    campaign.scheduleConfig && typeof campaign.scheduleConfig === "object"
      ? (campaign.scheduleConfig as { steps?: { stepIndex: number; delayDays?: number; delayBusinessDaysOnly?: boolean; preferredTime?: string; allowedDays?: number[] }[] })
      : null;
  const scheduleStepMap = new Map((scheduleCfgRaw?.steps ?? []).map((s) => [s.stepIndex, s]));
  const contactById = new Map(members.map((m) => [m.contact.id, m.contact]));

  const buildSequencePreviews = (contactId: string, step0Subject: string, step0Html: string, step0Text: string, step0TemplateId: string, step0TemplateName: string, step0TemplateVersion: number, step0Attachments: string[]) => {
    const contact = contactById.get(contactId);
    const mergeData = contact ? contactMergeData(contact) : {};
    if (campaign.sequenceSteps.length === 0) {
      return [
        {
          stepIndex: 0,
          label: "Main email",
          templateId: step0TemplateId,
          templateName: step0TemplateName,
          templateVersion: step0TemplateVersion,
          delayDays: 0,
          delayBusinessDaysOnly: true,
          subject: step0Subject,
          html: step0Html,
          text: step0Text,
          attachments: step0Attachments,
          missingFields: [],
        },
      ];
    }

    const sorted = [...campaign.sequenceSteps].sort((a, b) => a.stepIndex - b.stepIndex);
    let prevSubject = step0Subject;
    return sorted.map((st) => {
      const schedStep = scheduleStepMap.get(st.stepIndex);
      if (st.stepIndex === 0) {
        return {
          stepIndex: 0,
          label: "Main email",
          templateId: step0TemplateId,
          templateName: step0TemplateName,
          templateVersion: step0TemplateVersion,
          delayDays: 0,
          delayBusinessDaysOnly: true,
          subject: step0Subject,
          html: step0Html,
          text: step0Text,
          attachments: step0Attachments,
          missingFields: [],
        };
      }
      if (!st.template) {
        return {
          stepIndex: st.stepIndex,
          label: `Follow-up ${st.stepIndex}`,
          templateId: st.templateId,
          templateName: "Missing template",
          templateVersion: 0,
          delayDays: schedStep?.delayDays ?? st.delayDays,
          delayBusinessDaysOnly: schedStep?.delayBusinessDaysOnly ?? st.delayBusinessDaysOnly,
          preferredTime: schedStep?.preferredTime,
          allowedDays: schedStep?.allowedDays,
          subject: "",
          html: "",
          text: "",
          attachments: [],
          missingFields: [],
          error: `Missing template '${st.templateId}' for Step ${st.stepIndex}.`,
        };
      }
      const rawSubject =
        st.subjectMode === "THREADED"
          ? (/^re:\s*/i.test(prevSubject.trim()) ? prevSubject.trim() : `Re: ${prevSubject.trim()}`)
          : (st.customSubject || st.template.subject);
      const renderedStep = renderEmail(
        { subject: rawSubject, bodyHtml: st.template.bodyHtml, bodyText: st.template.bodyText },
        mergeData
      );
      prevSubject = renderedStep.subject;
      return {
        stepIndex: st.stepIndex,
        label: `Follow-up ${st.stepIndex}`,
        templateId: st.template.id,
        templateName: st.template.name,
        templateVersion: st.template.version,
        delayDays: schedStep?.delayDays ?? st.delayDays,
        delayBusinessDaysOnly: schedStep?.delayBusinessDaysOnly ?? st.delayBusinessDaysOnly,
        preferredTime: schedStep?.preferredTime,
        allowedDays: schedStep?.allowedDays,
        subject: renderedStep.subject,
        html: renderedStep.html,
        text: renderedStep.text,
        attachments: storedAttachments(st.template.attachments).map(({ name }) => name),
        missingFields: renderedStep.missingFields,
      };
    });
  };

  work.review.sample = work.ready.slice(0, sampleSize).map((r) => {
    const attachmentNames = r.attachments.map(({ name }) => name);
    return {
      contactId: r.contactId,
      email: r.email,
      subject: r.rendered.subject,
      html: r.rendered.html,
      text: r.rendered.text,
      missingFields: [],
      templateId: r.templateId,
      templateName: r.templateName,
      assignmentSource: r.assignmentSource,
      assignmentReason: r.assignmentReason,
      attachments: attachmentNames,
      isCustom: r.isCustom,
      sequencePreviews: buildSequencePreviews(
        r.contactId,
        r.rendered.subject,
        r.rendered.html,
        r.rendered.text,
        r.templateId,
        r.templateName,
        r.templateVersion,
        attachmentNames
      ),
    };
  });

  // Show at least one problem recipient's render when nobody is ready
  if (!work.review.sample.length && members[0]) {
    const defaultTemplate = eligibleTemplates[0]!;
    const r = renderEmail(
      { subject: defaultTemplate.subject, bodyHtml: defaultTemplate.bodyHtml, bodyText: defaultTemplate.bodyText },
      contactMergeData(members[0].contact)
    );
    work.review.sample.push({
      contactId: members[0].contact.id,
      email: members[0].contact.email,
      subject: r.subject,
      html: r.html,
      text: r.text,
      missingFields: r.missingFields,
      templateId: defaultTemplate.id,
      templateName: defaultTemplate.name,
      assignmentSource: "FALLBACK",
      assignmentReason: "Sample problem render",
      attachments: (defaultTemplate.attachments ?? []).map(({ name }) => name),
    });
  }
  return work;
}

export async function reviewCampaign(id: string): Promise<CampaignReviewDto> {
  const snapshot = await getLatestSnapshotForCampaign(id, ["ACTIVE", "APPROVED"]);
  if (snapshot) {
    const cfg = snapshot.templateConfig;
    const summary = snapshot.summary ?? {
      total: 0,
      fullyPersonalized: 0,
      usingFallback: 0,
      missingRequired: 0,
      unresolvedPlaceholders: 0,
      suppressed: 0,
      invalidTemplateVariables: [],
    };
    const frozenTotals = await prisma.$queryRaw<Array<{ total: number }>>`
      SELECT COUNT(*)::int AS "total"
      FROM "campaign_review_recipients"
      WHERE "snapshotId" = ${snapshot.id}
    `;
    const totalCount = frozenTotals[0]?.total ?? 0;
    const now = new Date();
    const liveSuppressions = await prisma.$queryRaw<Array<{ email: string; contactId: string | null; reason: keyof typeof SUPPRESSION_REASON_LABELS }>>`
      SELECT r."email"::text AS "email", r."contactId", s."reason"::text AS "reason"
      FROM "campaign_review_recipients" r
      INNER JOIN "suppression_entries" s ON lower(s."email"::text) = lower(r."email"::text)
      WHERE r."snapshotId" = ${snapshot.id}
        AND (s."expiresAt" IS NULL OR s."expiresAt" > ${now})
      ORDER BY lower(r."email"::text) ASC
    `;
    const suppressedEmailSet = new Set(liveSuppressions.map((s) => s.email.toLowerCase()));
    const suppressedList: CampaignReviewDto["suppressed"] = liveSuppressions.map((s) => ({
      email: s.email,
      contactId: s.contactId ?? "",
      reason: `Suppressed: ${SUPPRESSION_REASON_LABELS[s.reason]}`,
    }));

    const missingRows = await prisma.$queryRaw<
      Array<{ email: string; contactId: string | null; missingFields: string[]; unresolvedPlaceholders: string[] }>
    >`
      SELECT r."email"::text AS "email", r."contactId",
             COALESCE(s."missingFields", ARRAY[]::text[]) AS "missingFields",
             COALESCE(s."unresolvedPlaceholders", ARRAY[]::text[]) AS "unresolvedPlaceholders"
      FROM "campaign_review_recipients" r
      LEFT JOIN "campaign_review_recipient_steps" s ON s."recipientId" = r."id" AND s."stepIndex" = 0
      WHERE r."snapshotId" = ${snapshot.id}
        AND (
          r."personalizationStatus" = 'MISSING'
          OR cardinality(COALESCE(s."missingFields", ARRAY[]::text[])) > 0
          OR cardinality(COALESCE(s."unresolvedPlaceholders", ARRAY[]::text[])) > 0
        )
      ORDER BY lower(r."email"::text) ASC
    `;
    const missingList: CampaignReviewDto["missingFields"] = missingRows
      .filter((r) => !suppressedEmailSet.has(r.email.toLowerCase()))
      .map((r) => ({
        email: r.email,
        contactId: r.contactId ?? "",
        fields: r.missingFields.length > 0 ? r.missingFields : r.unresolvedPlaceholders,
      }));

    const breakdownRows = await prisma.$queryRaw<Array<{ templateId: string; count: number }>>`
      SELECT s."templateId", COUNT(*)::int AS "count"
      FROM "campaign_review_recipients" r
      INNER JOIN "campaign_review_recipient_steps" s ON s."recipientId" = r."id" AND s."stepIndex" = 0
      LEFT JOIN "suppression_entries" sup
        ON lower(sup."email"::text) = lower(r."email"::text)
       AND (sup."expiresAt" IS NULL OR sup."expiresAt" > ${now})
      WHERE r."snapshotId" = ${snapshot.id}
        AND sup."email" IS NULL
        AND r."personalizationStatus" <> 'MISSING'
        AND cardinality(s."missingFields") = 0
        AND cardinality(s."unresolvedPlaceholders") = 0
      GROUP BY s."templateId"
    `;
    const countsByTemplate = new Map(breakdownRows.map((b) => [b.templateId, b.count]));
    const readyCount = Math.max(0, totalCount - suppressedList.length - missingList.length);

    // Bounded sample preview query (LIMIT 5 — never loads the full audience)
    const sampleRows = await prisma.$queryRaw<
      Array<{
        id: string;
        contactId: string | null;
        email: string;
        firstName: string | null;
        lastName: string | null;
        company: string | null;
        title: string | null;
        phone: string | null;
        hotelSegment: string | null;
        contactPersona: string | null;
        referencedCustomFields: Record<string, string> | null;
        step0TemplateId: string;
        step0TemplateName: string;
        step0TemplateVersion: number;
        step0AssignmentSource: string;
      }>
    >`
      SELECT
        r."id", r."contactId", r."email"::text AS "email",
        r."firstName", r."lastName", r."company", r."title",
        r."phone", r."hotelSegment", r."contactPersona", r."referencedCustomFields",
        s."templateId" AS "step0TemplateId",
        s."templateName" AS "step0TemplateName",
        s."templateVersion" AS "step0TemplateVersion",
        s."assignmentSource" AS "step0AssignmentSource"
      FROM "campaign_review_recipients" r
      INNER JOIN "campaign_review_recipient_steps" s ON s."recipientId" = r."id" AND s."stepIndex" = 0
      LEFT JOIN "suppression_entries" sup
        ON lower(sup."email"::text) = lower(r."email"::text)
       AND (sup."expiresAt" IS NULL OR sup."expiresAt" > ${now})
      WHERE r."snapshotId" = ${snapshot.id}
        AND sup."email" IS NULL
        AND r."personalizationStatus" <> 'MISSING'
        AND cardinality(s."missingFields") = 0
        AND cardinality(s."unresolvedPlaceholders") = 0
      ORDER BY lower(r."email"::text) ASC, r."id" ASC
      LIMIT 5
    `;

    const templateById = new Map(cfg.templates.map((t) => [t.id, t]));
    const overrideByContactId = new Map(cfg.overrides.map((o) => [o.contactId, o]));
    const sample: CampaignReviewDto["sample"] = [];

    for (const r of sampleRows) {
      {
        const mergeData = contactMergeData({
          email: r.email,
          firstName: r.firstName,
          lastName: r.lastName,
          company: r.company,
          title: r.title,
          phone: r.phone,
          hotelSegment: r.hotelSegment,
          contactPersona: r.contactPersona,
          customFields: r.referencedCustomFields ?? {},
        });
        const customOverride = r.contactId ? overrideByContactId.get(r.contactId) : undefined;
        let step0Rendered: ReturnType<typeof renderEmail>;
        let step0Attachments: string[] = [];
        if (customOverride && customOverride.isCustom && customOverride.customSubject && customOverride.customBodyHtml) {
          step0Rendered = {
            subject: customOverride.customSubject,
            html: customOverride.customBodyHtml,
            text: customOverride.customBodyText || htmlToText(customOverride.customBodyHtml),
            missingFields: [],
          };
          step0Attachments = (templateById.get(customOverride.templateId)?.attachments ?? []).map((a) => a.name);
        } else {
          const tpl = templateById.get(r.step0TemplateId) ?? cfg.sequenceSteps.find((s) => s.stepIndex === 0);
          step0Rendered = tpl
            ? renderEmail({ subject: tpl.subject, bodyHtml: tpl.bodyHtml, bodyText: tpl.bodyText }, mergeData)
            : { subject: "", html: "", text: "", missingFields: [] };
          step0Attachments = (tpl?.attachments ?? []).map((a) => a.name);
        }

        let prevSubject = step0Rendered.subject;
        const sequencePreviews =
          cfg.sequenceSteps.length > 0
            ? [...cfg.sequenceSteps]
                .sort((a, b) => a.stepIndex - b.stepIndex)
                .map((st) => {
                  if (st.stepIndex === 0) {
                    return {
                      stepIndex: 0,
                      label: "Main email",
                      templateId: r.step0TemplateId,
                      templateName: r.step0TemplateName,
                      templateVersion: r.step0TemplateVersion,
                      delayDays: 0,
                      delayBusinessDaysOnly: true,
                      subject: step0Rendered.subject,
                      html: step0Rendered.html,
                      text: step0Rendered.text,
                      attachments: step0Attachments,
                      missingFields: [],
                    };
                  }
                  const rawSubject =
                    st.subjectMode === "THREADED"
                      ? /^re:\s*/i.test(prevSubject.trim())
                        ? prevSubject.trim()
                        : `Re: ${prevSubject.trim()}`
                      : st.customSubject || st.subject;
                  const renderedStep = renderEmail(
                    { subject: rawSubject, bodyHtml: st.bodyHtml, bodyText: st.bodyText },
                    mergeData
                  );
                  prevSubject = renderedStep.subject;
                  return {
                    stepIndex: st.stepIndex,
                    label: `Follow-up ${st.stepIndex}`,
                    templateId: st.templateId,
                    templateName: st.templateName,
                    templateVersion: st.templateVersion,
                    delayDays: st.delayDays,
                    delayBusinessDaysOnly: st.delayBusinessDaysOnly,
                    subject: renderedStep.subject,
                    html: renderedStep.html,
                    text: renderedStep.text,
                    attachments: st.attachments.map((a) => a.name),
                    missingFields: renderedStep.missingFields,
                  };
                })
            : [
                {
                  stepIndex: 0,
                  label: "Main email",
                  templateId: r.step0TemplateId,
                  templateName: r.step0TemplateName,
                  templateVersion: r.step0TemplateVersion,
                  delayDays: 0,
                  delayBusinessDaysOnly: true,
                  subject: step0Rendered.subject,
                  html: step0Rendered.html,
                  text: step0Rendered.text,
                  attachments: step0Attachments,
                  missingFields: [],
                },
              ];

        sample.push({
          contactId: r.contactId ?? "",
          email: r.email,
          subject: step0Rendered.subject,
          html: step0Rendered.html,
          text: step0Rendered.text,
          missingFields: [],
          templateId: r.step0TemplateId,
          templateName: r.step0TemplateName,
          assignmentSource: r.step0AssignmentSource as "SEQUENCE" | "OVERRIDE" | "RULE" | "FALLBACK",
          assignmentReason: `Snapshot v${snapshot.submissionVersion}`,
          attachments: step0Attachments,
          isCustom: Boolean(customOverride?.isCustom),
          sequencePreviews,
        });
      }
    }

    return {
      total: totalCount,
      ready: readyCount,
      templateErrors: summary.invalidTemplateVariables ?? [],
      missingFields: missingList,
      suppressed: suppressedList,
      issueCount: suppressedList.length + missingList.length,
      sample,
      templateBreakdown: cfg.templates.map((t) => ({
        templateId: t.id,
        templateName: t.name,
        count: countsByTemplate.get(t.id) ?? 0,
        isFallback: t.isFallback,
      })),
      rulesCount: cfg.rules.length,
      assignmentMode: cfg.assignmentMode as "SEQUENCE_ONLY" | "RULE_BASED",
      sequenceSummary: cfg.sequenceSteps.map((st) => ({
        stepIndex: st.stepIndex,
        label: st.stepIndex === 0 ? "Main template (Step 0)" : `Follow-up ${st.stepIndex}`,
        templateId: st.templateId,
        templateName: st.templateName,
        templateVersion: st.templateVersion,
        delayDays: st.delayDays,
        delayBusinessDaysOnly: st.delayBusinessDaysOnly,
        purpose: st.purpose,
      })),
      contentHash: snapshot.snapshotHash ?? "",
      snapshotId: snapshot.id,
      snapshotHash: snapshot.snapshotHash,
      submissionVersion: snapshot.submissionVersion,
      snapshotStatus: snapshot.status,
    };
  }

  return (await buildReview(id)).review;
}

// ---------------------------------------------------------------------------
// Draft editing
// ---------------------------------------------------------------------------

export function assertEditableStatus(status: CampaignStatus, _user?: { role?: string }) {
  if (status !== "DRAFT") {
    throw AppError.conflict(
      "NOT_EDITABLE",
      status === "PENDING_APPROVAL"
        ? "Withdraw the approval request before editing."
        : "Only draft campaigns can be edited."
    );
  }
}

/**
 * Canonical lock acquisition for campaign edits and approval.
 * Always acquires `review_snapshot:<campaignId>` advisory lock first, then
 * `FOR UPDATE` on the `campaigns` row to prevent deadlocks and races.
 */
export async function lockCampaignForUpdate(
  tx: Tx,
  id: string
): Promise<{ status: CampaignStatus }> {
  await acquireSnapshotLock(tx, id);
  const rows = await tx.$queryRaw<Array<{ id: string; status: CampaignStatus }>>`
    SELECT "id", "status"::text AS "status"
    FROM "campaigns"
    WHERE "id" = ${id}
    FOR UPDATE
  `;
  if (!rows[0]) throw AppError.notFound("CAMPAIGN_NOT_FOUND", "That campaign no longer exists.");
  return { status: rows[0].status };
}

export const SnapshotDeliverySettingsSchema = z.object({
  fromName: z.string().trim().min(1),
  fromEmail: z.string().nullable(),
  replyTo: z.string().nullable(),
  mailboxId: z.string().nullable(),
  outreachIdentityId: z.string().nullable(),
  sendRatePerMinute: z.number().pipe(CampaignInputSchema.shape.sendRatePerMinute),
  automationMode: CampaignAutomationModeSchema,
  scheduleConfig: CampaignScheduleConfigSchema.nullable(),
});

export function isValidSnapshotDeliverySettings(
  value: unknown
): value is z.infer<typeof SnapshotDeliverySettingsSchema> {
  return SnapshotDeliverySettingsSchema.safeParse(value).success;
}

export async function assertEditable(id: string, user?: { role?: string }) {
  const c = await getCampaignOr404(id);
  assertEditableStatus(c.status, user);
  return c;
}

// ---------------------------------------------------------------------------
// Approval flow
// ---------------------------------------------------------------------------

/**
 * Single-pass helper that validates templates, sequence structure, and custom overrides
 * against the loaded CampaignEvaluationContext without re-reading the audience.
 */
function collectCampaignTemplateErrors(ctx: CampaignEvaluationContext): string[] {
  const { campaign, eligibleTemplates } = ctx;
  const templateErrors: string[] = [];
  const validatedTemplateIds = new Set<string>();
  for (const t of eligibleTemplates) {
    validatedTemplateIds.add(t.id);
    const errs = validateTemplate({ subject: t.subject, bodyHtml: t.bodyHtml, bodyText: t.bodyText });
    for (const e of errs) templateErrors.push(`[${t.name}] ${e}`);
  }
  if (campaign.sequenceSteps.length > 0) {
    const seenIndexes = new Set<number>();
    const sortedSteps = [...campaign.sequenceSteps].sort((a, b) => a.stepIndex - b.stepIndex);
    for (const st of sortedSteps) {
      if (seenIndexes.has(st.stepIndex)) {
        templateErrors.push(`[Sequence] Duplicate sequence step index ${st.stepIndex}.`);
      }
      seenIndexes.add(st.stepIndex);
    }
    if (!seenIndexes.has(0)) {
      templateErrors.push("[Sequence] Missing Step 0 (main template) in sequence configuration.");
    } else {
      for (let expected = 0; expected < seenIndexes.size; expected++) {
        if (!seenIndexes.has(expected)) {
          templateErrors.push(`[Sequence] Sequence gap detected: Step ${expected} is missing.`);
          break;
        }
      }
    }
  }
  for (const st of campaign.sequenceSteps) {
    if (!st.template) {
      templateErrors.push(`[Step ${st.stepIndex}] Missing template mapping for sequence step ${st.stepIndex}.`);
      continue;
    }
    if (!validatedTemplateIds.has(st.template.id)) {
      validatedTemplateIds.add(st.template.id);
      const errs = validateTemplate({
        subject: st.template.subject,
        bodyHtml: st.template.bodyHtml,
        bodyText: st.template.bodyText,
      });
      for (const e of errs) templateErrors.push(`[Step ${st.stepIndex}: ${st.template.name}] ${e}`);
    }
  }
  for (const o of campaign.recipientOverrides) {
    if (o.isCustom && o.customSubject && o.customBodyHtml) {
      const errs = validateTemplate({
        subject: o.customSubject,
        bodyHtml: o.customBodyHtml,
        bodyText: o.customBodyText,
      });
      for (const e of errs) templateErrors.push(`[Custom Override ${o.contactId}] ${e}`);
    }
  }
  return templateErrors;
}

/**
 * Builds and finalizes an immutable CampaignReviewSnapshot from the live campaign state
 * in a SINGLE audience pass, reusing `loadCampaignEvaluationContext()` and
 * `evaluateRecipientStep0()` (exact dispatch parity).
 */
export async function submitCampaignReviewSnapshot(
  campaignId: string,
  submittedById: string,
  opts: {
    batchSize?: number;
    abandonedBuildAgeMs?: number;
    hooks?: SnapshotCreateHooks;
    requireCampaignDraft?: boolean;
    onFinalizeInTx?: Parameters<typeof createAndFinalizeReviewSnapshot>[0]["onFinalizeInTx"];
  } = {}
) {
  const ctx = await loadCampaignEvaluationContext(campaignId);
  const templateErrors = collectCampaignTemplateErrors(ctx);
  const initialConfigInput = contextToSnapshotConfigInput(ctx);
  const referencedCustomFieldKeys = getCampaignReferencedCustomFieldKeys(initialConfigInput);

  let readyCount = 0;
  let suppressedCount = 0;
  let issueCount = 0;
  const recipientRows: SnapshotRecipientRowInput[] = [];

  for (const { contact } of ctx.members) {
    const emailLower = contact.email.toLowerCase();
    const suppressed = ctx.suppressedBy.has(emailLower);
    const isPendingVerification = !contact.emailVerificationStatus || isVerificationStale(contact.emailVerifiedAt);
    const isInvalid = ctx.bouncedEmails.has(emailLower) || (!isPendingVerification && contact.emailVerificationStatus === "INVALID");
    const step0 = evaluateRecipientStep0(ctx, contact);

    if (suppressed) {
      suppressedCount++;
      issueCount++;
    } else if (!isInvalid && step0.rendered.missingFields.length === 0) {
      readyCount++;
    } else if (step0.rendered.missingFields.length > 0) {
      issueCount++;
    }

    recipientRows.push(
      buildSnapshotRecipientRow({
        contact,
        step0Template: {
          id: step0.templateId,
          name: step0.templateName,
          version: step0.templateVersion,
          subject: step0.templateParts.subject,
          bodyHtml: step0.templateParts.bodyHtml,
          bodyText: step0.templateParts.bodyText ?? null,
        },
        step0AssignmentSource: step0.assignmentSource,
        step0RenderedSubject: step0.rendered.subject,
        step0IsCustom: step0.isCustom,
        sequenceSteps: ctx.campaign.sequenceSteps.map((st) => ({
          stepIndex: st.stepIndex,
          templateId: st.templateId,
          subjectMode: st.subjectMode,
          customSubject: st.customSubject,
          template: st.template
            ? {
                id: st.template.id,
                name: st.template.name,
                version: st.template.version,
                subject: st.template.subject,
                bodyHtml: st.template.bodyHtml,
                bodyText: st.template.bodyText,
              }
            : null,
        })),
        referencedCustomFieldKeys,
        suppressed,
      })
    );
  }

  return createAndFinalizeReviewSnapshot({
    campaignId,
    submittedById,
    initialConfigInput,
    recipientRows,
    suppressedCount,
    invalidTemplateVariables: templateErrors,
    loadLiveConfigInput: async (tx) => contextToSnapshotConfigInput(await loadCampaignEvaluationContext(campaignId, tx)),
    requireCampaignDraft: opts.requireCampaignDraft,
    onFinalizeInTx: opts.onFinalizeInTx,
    batchSize: opts.batchSize,
    abandonedBuildAgeMs: opts.abandonedBuildAgeMs,
    hooks: opts.hooks,
  });
}

export async function requestApproval(
  req: Request,
  id: string,
  opts: { hooks?: SnapshotCreateHooks; batchSize?: number } = {}
) {
  // Single-pass load & preflight validation (no duplicate full-audience evaluation)
  const ctx = await loadCampaignEvaluationContext(id);
  if (ctx.campaign.status !== "DRAFT") {
    throw AppError.conflict("INVALID_STATUS", "Only drafts can be submitted for approval.");
  }
  const templateErrors = collectCampaignTemplateErrors(ctx);
  if (templateErrors.length) {
    throw AppError.badRequest("TEMPLATE_INVALID", `Fix the template first: ${templateErrors[0]}`);
  }

  const initialConfigInput = contextToSnapshotConfigInput(ctx);
  const referencedCustomFieldKeys = getCampaignReferencedCustomFieldKeys(initialConfigInput);

  let readyCount = 0;
  let suppressedCount = 0;
  let issueCount = 0;
  const recipientRows: SnapshotRecipientRowInput[] = [];

  for (const { contact } of ctx.members) {
    const emailLower = contact.email.toLowerCase();
    const suppressed = ctx.suppressedBy.has(emailLower);
    const isPendingVerification = !contact.emailVerificationStatus || isVerificationStale(contact.emailVerifiedAt);
    const isInvalid = ctx.bouncedEmails.has(emailLower) || (!isPendingVerification && contact.emailVerificationStatus === "INVALID");
    const step0 = evaluateRecipientStep0(ctx, contact);

    if (suppressed) {
      suppressedCount++;
      issueCount++;
    } else if (!isInvalid && step0.rendered.missingFields.length === 0) {
      readyCount++;
    } else if (step0.rendered.missingFields.length > 0) {
      issueCount++;
    }

    recipientRows.push(
      buildSnapshotRecipientRow({
        contact,
        step0Template: {
          id: step0.templateId,
          name: step0.templateName,
          version: step0.templateVersion,
          subject: step0.templateParts.subject,
          bodyHtml: step0.templateParts.bodyHtml,
          bodyText: step0.templateParts.bodyText ?? null,
        },
        step0AssignmentSource: step0.assignmentSource,
        step0RenderedSubject: step0.rendered.subject,
        step0IsCustom: step0.isCustom,
        sequenceSteps: ctx.campaign.sequenceSteps.map((st) => ({
          stepIndex: st.stepIndex,
          templateId: st.templateId,
          subjectMode: st.subjectMode,
          customSubject: st.customSubject,
          template: st.template
            ? {
                id: st.template.id,
                name: st.template.name,
                version: st.template.version,
                subject: st.template.subject,
                bodyHtml: st.template.bodyHtml,
                bodyText: st.template.bodyText,
              }
            : null,
        })),
        referencedCustomFieldKeys,
        suppressed,
      })
    );
  }

  if (readyCount === 0) {
    throw AppError.badRequest(
      "NO_RECIPIENTS",
      ctx.members.length === 0
        ? "The recipient list is empty."
        : "No recipient can receive this email yet. Fix the issues shown in the review."
    );
  }

  // Atomic: snapshot finalization + DRAFT -> PENDING_APPROVAL + audit log share ONE locked transaction
  return createAndFinalizeReviewSnapshot({
    campaignId: id,
    submittedById: req.user!.id,
    initialConfigInput,
    recipientRows,
    suppressedCount,
    invalidTemplateVariables: [],
    loadLiveConfigInput: async (tx) => contextToSnapshotConfigInput(await loadCampaignEvaluationContext(id, tx)),
    requireCampaignDraft: true,
    onFinalizeInTx: async (tx, finalized) => {
      await transition(
        tx,
        id,
        ["DRAFT"],
        { status: "PENDING_APPROVAL", approvalRequestedById: req.user!.id, approvalRequestedAt: new Date() },
        "Only drafts can be submitted for approval."
      );
      await audit(
        req,
        {
          action: "campaign.request_approval",
          entityType: "Campaign",
          entityId: id,
          metadata: {
            ready: readyCount,
            issues: issueCount,
            snapshotId: finalized.snapshot.id,
            submissionVersion: finalized.snapshot.submissionVersion,
            snapshotHash: finalized.snapshot.snapshotHash,
          },
        },
        tx
      );
    },
    batchSize: opts.batchSize,
    hooks: opts.hooks,
  });
}

export async function withdrawApproval(req: Request, id: string, note?: string) {
  await prisma.$transaction(async (tx) => {
    await transition(tx, id, ["PENDING_APPROVAL"], { status: "DRAFT", approvalRequestedById: null, approvalRequestedAt: null }, "This campaign isn't waiting for approval.");
    await withdrawActiveSnapshotForCampaign(id, note ?? "Approval request withdrawn.", tx);
    await audit(req, { action: "campaign.return_to_draft", entityType: "Campaign", entityId: id, metadata: note ? { note } : {} }, tx);
  });
}

/**
 * Returns an APPROVED or PAUSED campaign back to DRAFT in place when zero emails have been sent.
 * Removes materialized unsent Send rows so templates, rules, or lists can be edited safely.
 */
export async function returnCampaignToDraft(req: Request, id: string) {
  const campaign = await getCampaignOr404(id);
  if (!["APPROVED", "PAUSED"].includes(campaign.status)) {
    throw AppError.conflict("INVALID_STATUS", "Only approved or paused campaigns can return directly to draft.");
  }

  const sentCount = await prisma.send.count({
    where: { campaignId: id, status: "SENT" },
  });
  if (sentCount > 0) {
    throw AppError.conflict(
      "ALREADY_SENT",
      "Some emails have already been sent. Use \"Save remaining as draft\" to edit templates or recipients without losing sent history."
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.campaignRecipientState.deleteMany({ where: { campaignId: id } });
    await tx.send.deleteMany({ where: { campaignId: id } });
    await transition(
      tx,
      id,
      ["APPROVED", "PAUSED"],
      {
        status: "DRAFT",
        approvedAt: null,
        approvedById: null,
        approvalRequestedAt: null,
        approvalRequestedById: null,
        startedAt: null,
        pausedReason: null,
        subject: null,
        bodyHtml: null,
        bodyText: null,
        contentHash: null,
      },
      "This campaign changed state; refresh and try again."
    );
    await audit(req, { action: "campaign.return_to_draft", entityType: "Campaign", entityId: id, metadata: { fromStatus: campaign.status } }, tx);
  });
}

/**
 * Clones a started/paused/completed/cancelled campaign into a new DRAFT campaign containing
 * only contacts that have not yet been sent, replied, bounced, or unsubscribed.
 */
export async function saveRemainingAsDraft(req: Request, id: string): Promise<string> {
  const source = await prisma.campaign.findUnique({
    where: { id },
    include: {
      contactList: {
        include: { members: { include: { contact: { select: { id: true, email: true } } } } },
      },
      campaignTemplates: true,
      rules: true,
      sequenceSteps: { orderBy: { stepIndex: "asc" } },
      recipientOverrides: true,
    },
  });
  if (!source) throw AppError.notFound("CAMPAIGN_NOT_FOUND", "That campaign no longer exists.");
  if (!["SENDING", "PAUSED", "COMPLETED", "CANCELLED"].includes(source.status)) {
    throw AppError.conflict("INVALID_STATUS", "Save remaining as draft is only available once a campaign has started.");
  }

  const excludedSends = await prisma.send.findMany({
    where: {
      campaignId: id,
      OR: [
        { status: "SENT" },
        { repliedAt: { not: null } },
        { bouncedAt: { not: null } },
        { unsubscribedAt: { not: null } },
      ],
    },
    select: { email: true },
  });
  const excludedEmails = new Set(excludedSends.map((s) => s.email.toLowerCase()));

  const remainingContactIds = source.contactList.members
    .filter((m) => !excludedEmails.has(m.contact.email.toLowerCase()))
    .map((m) => m.contactId);

  if (remainingContactIds.length === 0) {
    throw AppError.badRequest(
      "NO_REMAINING_RECIPIENTS",
      "All recipients in this campaign have already been sent to or resolved."
    );
  }
  const remainingContactIdSet = new Set(remainingContactIds);

  const uniqueSuffix = `Remaining ${new Date().toISOString().slice(5, 16).replace("T", " ")} (${Math.random().toString(36).slice(2, 5)})`;

  return prisma.$transaction(async (tx) => {
    const newList = await tx.contactList.create({
      data: {
        name: `${source.contactList.name} (${uniqueSuffix})`.slice(0, 120),
        description: source.contactList.description,
        isShared: source.contactList.isShared,
        createdById: req.user!.id,
      },
    });
    await tx.listMembership.createMany({
      data: remainingContactIds.map((contactId) => ({ contactListId: newList.id, contactId })),
      skipDuplicates: true,
    });

    let resolvedSender: Awaited<ReturnType<typeof resolveAndValidateCampaignSender>>;
    try {
      resolvedSender = await resolveAndValidateCampaignSender({
        user: req.user!,
        mailboxId: source.mailboxId,
        fromName: req.user!.name,
        replyTo: null,
      });
    } catch {
      const userDefault = await tx.mailboxAccess.findFirst({
        where: { userId: req.user!.id, status: "APPROVED" },
        include: { mailbox: { select: { id: true, isActive: true } } },
        orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
      });
      resolvedSender = await resolveAndValidateCampaignSender({
        user: req.user!,
        mailboxId: userDefault?.mailbox.isActive ? userDefault.mailbox.id : null,
        fromName: req.user!.name,
        replyTo: null,
      });
    }

    const newCampaign = await tx.campaign.create({
      data: {
        name: `${source.name} (${uniqueSuffix})`.slice(0, 120),
        description: source.description,
        outreachType: source.outreachType,
        templateId: source.templateId,
        contactListId: newList.id,
        fromName: resolvedSender.fromName,
        fromEmail: resolvedSender.fromEmail,
        mailboxId: resolvedSender.mailboxId,
        outreachIdentityId: resolvedSender.outreachIdentityId,
        replyTo: resolvedSender.replyTo,
        sendRatePerMinute: source.sendRatePerMinute,
        automationMode: source.automationMode,
        createdById: req.user!.id,
      },
    });

    if (source.campaignTemplates.length > 0) {
      await tx.campaignTemplate.createMany({
        data: source.campaignTemplates.map((ct) => ({
          campaignId: newCampaign.id,
          templateId: ct.templateId,
          isFallback: ct.isFallback,
          priority: ct.priority,
        })),
      });
    }
    if (source.rules.length > 0) {
      await tx.campaignRule.createMany({
        data: source.rules.map((r) => ({
          campaignId: newCampaign.id,
          templateId: r.templateId,
          priority: r.priority,
          hotelSegment: r.hotelSegment,
          contactPersona: r.contactPersona,
          city: r.city,
          requiresVerified: r.requiresVerified,
          minConfidence: r.minConfidence,
          description: r.description,
        })),
      });
    }
    if (source.sequenceSteps.length > 0) {
      await tx.campaignSequenceStep.createMany({
        data: source.sequenceSteps.map((s) => ({
          campaignId: newCampaign.id,
          stepIndex: s.stepIndex,
          purpose: s.purpose,
          delayDays: s.delayDays,
          delayBusinessDaysOnly: s.delayBusinessDaysOnly,
          subjectMode: s.subjectMode,
          customSubject: s.customSubject,
          templateId: s.templateId,
          promptInstructions: s.promptInstructions,
        })),
      });
    }
    const remainingOverrides = source.recipientOverrides.filter((o) => remainingContactIdSet.has(o.contactId));
    if (remainingOverrides.length > 0) {
      await tx.campaignRecipientOverride.createMany({
        data: remainingOverrides.map((o) => ({
          campaignId: newCampaign.id,
          contactId: o.contactId,
          templateId: o.templateId,
          customSubject: o.customSubject,
          customBodyHtml: o.customBodyHtml,
          customBodyText: o.customBodyText,
          isCustom: o.isCustom,
          reason: o.reason,
        })),
      });
    }

    await audit(
      req,
      {
        action: "campaign.save_remaining_draft",
        entityType: "Campaign",
        entityId: newCampaign.id,
        metadata: { sourceCampaignId: id, remainingCount: remainingContactIds.length },
      },
      tx
    );

    return newCampaign.id;
  });
}

export async function approveCampaign(
  req: Request,
  id: string,
  seen: { contentHash?: string; ready?: number; snapshotId?: string; snapshotHash?: string },
  hooks?: { afterLock?: () => Promise<void> }
) {
  const user = req.user!;
  const campaignOwner = await prisma.campaign.findUnique({
    where: { id },
    select: {
      id: true,
      createdById: true,
      mailboxId: true,
      outreachIdentityId: true,
      fromName: true,
      fromEmail: true,
      replyTo: true,
      replyToApprovedById: true,
    },
  });
  if (!campaignOwner) throw AppError.notFound("CAMPAIGN_NOT_FOUND", "That campaign no longer exists.");

  const authority = await revalidateSendAuthority({ campaign: campaignOwner });
  if (!authority.ok) {
    throw AppError.conflict("MAILBOX_NOT_CONFIGURED", authority.reason);
  }
  const domain = messageIdDomain(authority.mailbox.email);
  await prisma.$transaction(
    async (tx) => {
      if (typeof (tx as { $queryRaw?: unknown }).$queryRaw === "function") {
        await lockCampaignForUpdate(tx, id);
      } else {
        await acquireSnapshotLock(tx, id);
      }
      if (hooks?.afterLock) {
        await hooks.afterLock();
      }
      const campaign = await getCampaignOr404(id, tx);
      if (campaign.status !== "PENDING_APPROVAL") throw AppError.conflict("INVALID_STATUS", "This campaign isn't waiting for approval.");
      if (!FOUNDER_SELF_APPROVAL_ALLOWED && campaign.approvalRequestedById === user.id) {
        throw AppError.forbidden("SELF_APPROVAL", "Another founder must approve a campaign you submitted.");
      }

      // Check for an ACTIVE immutable submission snapshot (source of truth when present)
      const activeSnapshot =
        typeof (tx as { $queryRaw?: unknown }).$queryRaw === "function"
          ? await getLatestSnapshotForCampaign(id, ["ACTIVE"], tx)
          : null;

      let work: ReviewWork;
      let approvalHash: string;
      let approvedSnapshotId: string | null = null;

      if (activeSnapshot) {
        // Strict snapshot validation — NEVER fall back to live review data when a snapshot exists
        if (
          !seen.snapshotId ||
          !seen.snapshotHash ||
          seen.snapshotId !== activeSnapshot.id ||
          seen.snapshotHash !== activeSnapshot.snapshotHash
        ) {
          throw AppError.conflict(
            "REVIEW_STALE",
            "The submitted review snapshot does not match the active snapshot for this campaign. Refresh and review again before approving."
          );
        }

        const cfg = activeSnapshot.templateConfig;
        // Fail closed if frozen delivery settings are missing or malformed on an ACTIVE snapshot
        if (!isValidSnapshotDeliverySettings(cfg.deliverySettings)) {
          throw AppError.conflict(
            "SNAPSHOT_INVALID",
            "The active review snapshot is missing valid frozen delivery settings. Return to draft and re-submit for review before approving."
          );
        }
        // Verify mutable campaign delivery settings (sender, automation, rate, schedule) were NOT altered
        // while the campaign waited in PENDING_APPROVAL.
        const liveDelivery = {
          fromName: campaign.fromName,
          fromEmail: campaign.fromEmail ?? null,
          replyTo: campaign.replyTo ?? null,
          mailboxId: campaign.mailboxId ?? null,
          outreachIdentityId: campaign.outreachIdentityId ?? null,
          sendRatePerMinute: campaign.sendRatePerMinute,
          automationMode: campaign.automationMode,
          scheduleConfig: campaign.scheduleConfig ?? null,
        };
        if (canonicalJson(liveDelivery) !== canonicalJson(cfg.deliverySettings)) {
          throw AppError.conflict(
            "REVIEW_STALE",
            "Campaign sender, automation, rate, or schedule settings changed after submission. Return to draft and re-submit for review before approving."
          );
        }

        const templateById = new Map(cfg.templates.map((t) => [t.id, t]));
        const step0TplConfig = cfg.sequenceSteps.find((s) => s.stepIndex === 0);
        const overrideByContactId = new Map(cfg.overrides.map((o) => [o.contactId, o]));

        const ready: ReadyRecipient[] = [];
        const skipped: SkippedRecipient[] = [];
        const now = new Date();
        let frozenCount = 0;

        for await (const batch of iterateSnapshotRecipientBatches(activeSnapshot.id, 200, tx)) {
          frozenCount += batch.length;
          const batchEmails = batch.map((r) => r.email);
          const [suppressions, bouncedSends] = await Promise.all([
            tx.suppressionEntry.findMany({ where: { email: { in: batchEmails } } }),
            tx.send.findMany({
              where: { email: { in: batchEmails }, bouncedAt: { not: null } },
              select: { email: true },
              distinct: ["email"],
            }),
          ]);
          const suppressedBy = new Map(
            suppressions.filter((s) => !s.expiresAt || s.expiresAt > now).map((s) => [s.email.toLowerCase(), s.reason])
          );
          const bouncedEmails = new Set(bouncedSends.map((b) => b.email.toLowerCase()));

          for (const r of batch) {
            const emailLower = r.email.toLowerCase();
            const supReason = suppressedBy.get(emailLower);
            if (supReason) {
              skipped.push({
                contactId: r.contactId ?? "",
                email: r.email,
                reason: `Suppressed: ${SUPPRESSION_REASON_LABELS[supReason]}`,
                templateId: r.step0TemplateId,
                templateVersion: r.step0TemplateVersion,
              });
              continue;
            }
            if (bouncedEmails.has(emailLower)) {
              skipped.push({
                contactId: r.contactId ?? "",
                email: r.email,
                reason: "Invalid email: Previous hard bounce",
                templateId: r.step0TemplateId,
                templateVersion: r.step0TemplateVersion,
              });
              continue;
            }
            if (r.personalizationStatus === "MISSING" || r.step0MissingFields.length > 0 || r.step0UnresolvedPlaceholders.length > 0) {
              const detail =
                r.step0MissingFields.length > 0
                  ? `Missing: ${r.step0MissingFields.join(", ")}`
                  : `Unresolved: ${r.step0UnresolvedPlaceholders.join(", ")}`;
              skipped.push({
                contactId: r.contactId ?? "",
                email: r.email,
                reason: detail,
                templateId: r.step0TemplateId,
                templateVersion: r.step0TemplateVersion,
              });
              continue;
            }

            const customOverride = r.contactId ? overrideByContactId.get(r.contactId) : undefined;
            let rendered: ReturnType<typeof renderEmail>;
            let attachments: StoredTemplateAttachment[] = [];
            let isCustom = false;

            if (customOverride && customOverride.isCustom && customOverride.customSubject && customOverride.customBodyHtml) {
              rendered = {
                subject: customOverride.customSubject,
                html: customOverride.customBodyHtml,
                text: customOverride.customBodyText || htmlToText(customOverride.customBodyHtml),
                missingFields: [],
              };
              isCustom = true;
              const tpl = templateById.get(customOverride.templateId);
              if (tpl) attachments = tpl.attachments;
            } else {
              const tpl = templateById.get(r.step0TemplateId);
              const parts: TemplateParts = tpl
                ? { subject: tpl.subject, bodyHtml: tpl.bodyHtml, bodyText: tpl.bodyText }
                : step0TplConfig
                ? { subject: step0TplConfig.subject, bodyHtml: step0TplConfig.bodyHtml, bodyText: step0TplConfig.bodyText }
                : { subject: campaign.template.subject, bodyHtml: campaign.template.bodyHtml, bodyText: campaign.template.bodyText };
              attachments = tpl ? tpl.attachments : step0TplConfig ? step0TplConfig.attachments : [];
              rendered = renderEmail(
                parts,
                contactMergeData({
                  email: r.email,
                  firstName: r.firstName,
                  lastName: r.lastName,
                  company: r.company,
                  title: r.title,
                  phone: r.phone,
                  hotelSegment: r.hotelSegment,
                  contactPersona: r.contactPersona,
                  customFields: r.referencedCustomFields ?? {},
                })
              );
            }

            if (rendered.missingFields.length > 0) {
              skipped.push({
                contactId: r.contactId ?? "",
                email: r.email,
                reason: `Missing: ${rendered.missingFields.join(", ")}`,
                templateId: r.step0TemplateId,
                templateVersion: r.step0TemplateVersion,
              });
              continue;
            }

            ready.push({
              contactId: r.contactId ?? "",
              email: r.email,
              rendered,
              templateId: r.step0TemplateId,
              templateVersion: r.step0TemplateVersion,
              attachments,
              templateName: r.step0TemplateName,
              assignmentSource: r.step0AssignmentSource as ReadyRecipient["assignmentSource"],
              assignmentReason: `Approved from immutable snapshot v${activeSnapshot.submissionVersion}`,
              isCustom,
            });
          }
        }

        if (frozenCount === 0) {
          throw AppError.badRequest("NOT_READY", "This snapshot contains no recipients.");
        }
        if (ready.length === 0) {
          throw AppError.badRequest("NOT_READY", "This campaign has no recipients ready to receive it.");
        }

        approvalHash = activeSnapshot.snapshotHash!;
        approvedSnapshotId = activeSnapshot.id;
        work = {
          review: {
            total: frozenCount,
            ready: ready.length,
            templateErrors: [],
            missingFields: [],
            suppressed: [],
            issueCount: skipped.length,
            sample: [],
            templateBreakdown: [],
            rulesCount: cfg.rules.length,
            contentHash: approvalHash,
          },
          ready,
          skipped,
        };
      } else {
        // Legacy campaign path (no review snapshot exists)
        work = await buildReview(id, tx);
        if (!seen.contentHash || seen.ready === undefined || work.review.contentHash !== seen.contentHash || work.review.ready !== seen.ready) {
          const previousDigests =
            campaign.recipientDigests && typeof campaign.recipientDigests === "object" && !Array.isArray(campaign.recipientDigests)
              ? (campaign.recipientDigests as Record<string, string>)
              : {};
          const currentDigests: Record<string, string> = {};
          for (const r of work.ready) {
            currentDigests[r.email.toLowerCase()] = hashString(
              JSON.stringify({
                status: "ready",
                email: r.email.toLowerCase(),
                subject: r.rendered.subject,
                html: r.rendered.html,
                text: r.rendered.text,
                attachmentIds: r.attachments.map((a) => `${a.id}:${a.size}:${a.name}`).sort(),
                purpose: campaign.outreachType,
              })
            );
          }
          for (const s of work.skipped) {
            currentDigests[s.email.toLowerCase()] = hashString(
              JSON.stringify({
                status: "skipped",
                email: s.email.toLowerCase(),
                reason: s.reason,
                purpose: campaign.outreachType,
              })
            );
          }
          const addedEmails = Object.keys(currentDigests).filter((e) => !(e in previousDigests));
          const removedEmails = Object.keys(previousDigests).filter((e) => !(e in currentDigests));
          const changedEmails = Object.keys(currentDigests).filter(
            (e) => e in previousDigests && previousDigests[e] !== currentDigests[e]
          );
          throw AppError.conflict(
            "REVIEW_STALE",
            "The template, recipients, attachments, purpose, or screening state changed since you reviewed it. Review it again before approving.",
            { changedEmails, addedEmails, removedEmails }
          );
        }
        if (work.review.templateErrors.length || work.review.ready === 0) {
          throw AppError.badRequest("NOT_READY", "This campaign has no recipients ready to receive it.");
        }
        approvalHash = work.review.contentHash;
      }

      // Stage 1: Acquire deterministic per-email PostgreSQL advisory locks inside the approval transaction
      // so concurrent approvals targeting the same email serialize cleanly.
      const lockEmails = [
        ...new Set([
          ...work.ready.map((r) => r.email.toLowerCase()),
          ...work.skipped.map((s) => s.email.toLowerCase()),
        ]),
      ].sort();
      for (const em of lockEmails) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${em}))`;
      }

      // Recompute org-wide screening inside the transaction after acquiring locks
      const screening = await screenCampaignRecipients(id, tx);
      const screeningByEmail = new Map(screening.rows.map((r) => [r.email.toLowerCase(), r]));
      const missingScreeningReady: string[] = [];
      const blockedReady: string[] = [];
      const staleAckReady: string[] = [];
      const unackedWarnReady: string[] = [];
      const approvedReady = [];
      const screeningSkipped: Array<{ contactId: string; email: string; reason: string; templateId?: string; templateVersion?: number; assignmentReason?: string }> = [];
      const recipientDigests: Record<string, string> = {};

      for (const s of work.skipped) {
        const sr = screeningByEmail.get(s.email.toLowerCase());
        recipientDigests[s.email.toLowerCase()] = hashString(
          JSON.stringify({
            status: "skipped",
            email: s.email.toLowerCase(),
            reason: s.reason,
            category: sr?.category ?? null,
            evidenceHash: sr?.evidenceHash ?? null,
            purpose: screening.campaignPurpose,
          })
        );
      }

      for (const r of work.ready) {
        const sr = screeningByEmail.get(r.email.toLowerCase());
        // Fail closed: missing screening row must NEVER silently become an approved recipient
        if (!sr) {
          missingScreeningReady.push(r.email);
          continue;
        }
        recipientDigests[r.email.toLowerCase()] = hashString(
          JSON.stringify({
            status: "ready",
            email: r.email.toLowerCase(),
            subject: r.rendered.subject,
            html: r.rendered.html,
            text: r.rendered.text,
            attachmentIds: r.attachments.map((a) => `${a.id}:${a.size}:${a.name}`).sort(),
            purpose: screening.campaignPurpose,
            decision: sr.effectiveDecision,
            category: sr.category,
            evidenceHash: sr.evidenceHash,
            reason: sr.decisionReason ?? null,
          })
        );
        if (sr.hardBlocked || sr.effectiveDecision === "EXCLUDE") {
          screeningSkipped.push({
            contactId: r.contactId,
            email: r.email,
            reason: `Screening (${sr.category}): ${sr.reason}`,
            templateId: r.templateId,
            templateVersion: r.templateVersion,
            assignmentReason: r.assignmentReason,
          });
          continue;
        }
        if (sr.requiresOverride) {
          blockedReady.push(r.email);
          continue;
        }
        if (sr.stale) {
          staleAckReady.push(r.email);
          continue;
        }
        if (sr.requiresAcknowledgement) {
          unackedWarnReady.push(r.email);
          continue;
        }
        approvedReady.push(r);
      }

      if (missingScreeningReady.length > 0) {
        throw AppError.conflict(
          "SCREENING_MISSING",
          `Approval halted: missing screening record for ${missingScreeningReady.length} recipient(s). Re-screen the campaign and try again.`,
          { missingEmails: missingScreeningReady }
        );
      }

      if (blockedReady.length > 0 || staleAckReady.length > 0 || unackedWarnReady.length > 0) {
        const parts: string[] = [];
        if (blockedReady.length) parts.push(`${blockedReady.length} blocked recipient(s) require Founder/Founder Office override`);
        if (staleAckReady.length) parts.push(`${staleAckReady.length} recipient(s) have stale acknowledgements requiring re-review`);
        if (unackedWarnReady.length) parts.push(`${unackedWarnReady.length} warning recipient(s) require explicit acknowledgement`);
        throw AppError.conflict(
          "SCREENING_BLOCKED",
          `Approval halted by recipient screening: ${parts.join("; ")}.`,
          { blockedEmails: blockedReady, staleEmails: staleAckReady, unacknowledgedEmails: unackedWarnReady }
        );
      }
      if (approvedReady.length === 0) {
        throw AppError.badRequest("NOT_READY", "All recipients were excluded by screening or validation.");
      }

      const approvedAt = new Date();
      const approvedSequenceSnapshot =
        activeSnapshot && activeSnapshot.templateConfig.sequenceSteps.length > 0
          ? buildApprovedSequenceSnapshot({
              approvalHash,
              approvedAt,
              scheduleConfig: activeSnapshot.templateConfig.deliverySettings?.scheduleConfig ?? campaign.scheduleConfig,
              sequenceSteps: activeSnapshot.templateConfig.sequenceSteps.map((st) => ({
                stepIndex: st.stepIndex,
                purpose: st.purpose,
                delayDays: st.delayDays,
                delayBusinessDaysOnly: st.delayBusinessDaysOnly,
                subjectMode: st.subjectMode,
                customSubject: st.customSubject,
                templateId: st.templateId,
                promptInstructions: null,
                template: {
                  id: st.templateId,
                  name: st.templateName,
                  version: st.templateVersion,
                  subject: st.subject,
                  bodyHtml: st.bodyHtml,
                  bodyText: st.bodyText,
                  attachments: st.attachments,
                },
              })),
              storedAttachmentsFn: storedAttachments,
            })
          : campaign.sequenceSteps.length > 0
          ? buildApprovedSequenceSnapshot({
              approvalHash,
              approvedAt,
              scheduleConfig: campaign.scheduleConfig,
              sequenceSteps: campaign.sequenceSteps,
              storedAttachmentsFn: storedAttachments,
            })
          : null;

      await transition(
        tx,
        id,
        ["PENDING_APPROVAL"],
        {
          status: "APPROVED",
          approvedById: user.id,
          approvalRole: user.role,
          approvedAt,
          subject: activeSnapshot
            ? (activeSnapshot.templateConfig.sequenceSteps.find((s) => s.stepIndex === 0)?.subject ??
              activeSnapshot.templateConfig.templates[0]?.subject ??
              campaign.template.subject)
            : campaign.template.subject,
          bodyHtml: activeSnapshot
            ? (activeSnapshot.templateConfig.sequenceSteps.find((s) => s.stepIndex === 0)?.bodyHtml ??
              activeSnapshot.templateConfig.templates[0]?.bodyHtml ??
              campaign.template.bodyHtml)
            : campaign.template.bodyHtml,
          bodyText: activeSnapshot
            ? (activeSnapshot.templateConfig.sequenceSteps.find((s) => s.stepIndex === 0)?.bodyText ??
              activeSnapshot.templateConfig.templates[0]?.bodyText ??
              campaign.template.bodyText)
            : campaign.template.bodyText,
          contentHash: approvalHash,
          recipientDigests: recipientDigests as unknown as Prisma.InputJsonValue,
          ...(approvedSequenceSnapshot
            ? { approvedSequenceSnapshot: approvedSequenceSnapshot as unknown as Prisma.InputJsonValue }
            : {}),
        },
        "This campaign isn't waiting for approval."
      );

      if (approvedSnapshotId) {
        await transitionSnapshotStatus(tx, approvedSnapshotId, "APPROVED", "Campaign approved.", user.id);
      }

      const rows: Prisma.SendCreateManyInput[] = approvedReady.map((r) => {
        const sendId = crypto.randomUUID();
        const content = withFooter(r.rendered.html, r.rendered.text, unsubscribeUrl(sendId), campaign.fromName);
        return {
          id: sendId,
          campaignId: id,
          mailboxId: authority.snapshot.mailboxId,
          sentByUserId: authority.snapshot.sentByUserId,
          fromNameSnapshot: authority.snapshot.fromNameSnapshot,
          fromEmailSnapshot: authority.snapshot.fromEmailSnapshot,
          replyToSnapshot: authority.snapshot.replyToSnapshot,
          outreachIdentityId: authority.snapshot.outreachIdentityId,
          identityVersion: authority.snapshot.identityVersion,
          identityApprovedById: authority.snapshot.identityApprovedById,
          contactId: r.contactId,
          email: r.email,
          subject: r.rendered.subject,
          html: content.html,
          text: content.text,
          messageId: `<${sendId}@${domain}>`,
          status: "PENDING",
          templateId: r.templateId,
          templateVersion: r.templateVersion,
          assignmentReason: r.assignmentReason,
          stepIndex: 0,
          scheduledFor: new Date(),
          approvedAt: new Date(),
          attachments: r.attachments,
        };
      });
      for (const s of [...work.skipped, ...screeningSkipped]) {
        const sendId = crypto.randomUUID();
        rows.push({
          id: sendId,
          campaignId: id,
          contactId: s.contactId,
          email: s.email,
          subject: "",
          html: "",
          text: "",
          messageId: `<${sendId}@${domain}>`,
          status: "SKIPPED",
          skipReason: s.reason,
          templateId: s.templateId ?? null,
          templateVersion: s.templateVersion ?? null,
          assignmentReason: s.assignmentReason ?? null,
          stepIndex: 0,
          attachments: [],
        });
      }
      for (let i = 0; i < rows.length; i += 1000) {
        await tx.send.createMany({ data: rows.slice(i, i + 1000), skipDuplicates: true });
      }

      await initializeRecipientStates(id, work.ready, tx);

      await audit(req, { action: "campaign.approve", entityType: "Campaign", entityId: id, metadata: { recipients: work.ready.length, skipped: work.skipped.length } }, tx);
    },
    { timeout: 120_000, maxWait: 10_000 }
  );
}

// ---------------------------------------------------------------------------
// Sending control
// ---------------------------------------------------------------------------

async function requireCampaignMailbox(id: string): Promise<void> {
  const campaign = await prisma.campaign.findUnique({
    where: { id },
    select: {
      id: true,
      createdById: true,
      mailboxId: true,
      outreachIdentityId: true,
      fromName: true,
      fromEmail: true,
      replyTo: true,
      replyToApprovedById: true,
    },
  });
  if (!campaign) throw AppError.notFound("CAMPAIGN_NOT_FOUND", "That campaign no longer exists.");
  const authority = await revalidateSendAuthority({ campaign });
  if (!authority.ok) {
    throw AppError.conflict("MAILBOX_NOT_CONFIGURED", authority.reason);
  }
}

export async function startCampaign(req: Request, id: string, scheduleConfig?: CampaignScheduleConfig) {
  const blocker = liveSendingBlocker();
  if (blocker) throw AppError.conflict("LIVE_SENDING_LOCKED", blocker);
  await requireCampaignMailbox(id);
  await prisma.$transaction(async (tx) => {
    const now = new Date();
    const initialAt = scheduleConfig?.initialSendAt ? new Date(scheduleConfig.initialSendAt) : now;
    const existingForSnapshot = scheduleConfig
      ? await tx.campaign.findUnique({
          where: { id },
          select: { approvedSequenceSnapshot: true },
        })
      : null;
    const updatedSnapshot =
      scheduleConfig && existingForSnapshot?.approvedSequenceSnapshot
        ? updateSnapshotScheduleConfig(existingForSnapshot.approvedSequenceSnapshot, scheduleConfig)
        : null;

    await transition(
      tx,
      id,
      ["APPROVED"],
      {
        status: "SENDING",
        startedAt: now,
        pausedReason: null,
        ...(scheduleConfig ? { scheduleConfig: scheduleConfig as unknown as Prisma.InputJsonValue } : {}),
        ...(updatedSnapshot
          ? { approvedSequenceSnapshot: updatedSnapshot as unknown as Prisma.InputJsonValue }
          : {}),
      },
      "Only approved campaigns can be started."
    );

    if (scheduleConfig) {
      await tx.send.updateMany({
        where: { campaignId: id, stepIndex: 0, status: "PENDING" },
        data: { scheduledFor: initialAt },
      });
      await tx.campaignRecipientState.updateMany({
        where: { campaignId: id, state: "PENDING_INITIAL" },
        data: { nextActionAt: initialAt },
      });
      for (const step of scheduleConfig.steps) {
        await tx.campaignSequenceStep.updateMany({
          where: { campaignId: id, stepIndex: step.stepIndex },
          data: { delayDays: step.delayDays, delayBusinessDaysOnly: step.delayBusinessDaysOnly },
        });
      }
    }

    await audit(
      req,
      {
        action: "campaign.start",
        entityType: "Campaign",
        entityId: id,
        metadata: scheduleConfig
          ? { scheduledFor: initialAt.toISOString(), timezone: scheduleConfig.timezone, scheduleConfig }
          : {},
      },
      tx
    );
  });
}

export async function rescheduleRemainingCampaign(req: Request, id: string, scheduleConfig: CampaignScheduleConfig) {
  return prisma.$transaction(
    async (tx) => {
      const locked = await lockCampaignForUpdate(tx, id);
      if (!["APPROVED", "SENDING", "PAUSED"].includes(locked.status)) {
        throw AppError.conflict("INVALID_STATUS", "Only approved, sending, or paused campaigns can have remaining sends rescheduled.");
      }

      const existingForSnapshot = await tx.campaign.findUnique({
        where: { id },
        select: { approvedSequenceSnapshot: true },
      });
      const updatedSnapshot = existingForSnapshot?.approvedSequenceSnapshot
        ? updateSnapshotScheduleConfig(existingForSnapshot.approvedSequenceSnapshot, scheduleConfig)
        : null;

      await tx.campaign.update({
        where: { id },
        data: {
          scheduleConfig: scheduleConfig as unknown as Prisma.InputJsonValue,
          ...(updatedSnapshot
            ? { approvedSequenceSnapshot: updatedSnapshot as unknown as Prisma.InputJsonValue }
            : {}),
        },
      });

      for (const step of scheduleConfig.steps) {
        await tx.campaignSequenceStep.updateMany({
          where: { campaignId: id, stepIndex: step.stepIndex },
          data: { delayDays: step.delayDays, delayBusinessDaysOnly: step.delayBusinessDaysOnly },
        });
      }

      let updatedInitial = 0;
      let updatedFollowUps = 0;
      let cancelledPastEndDate = 0;

      if (scheduleConfig.initialSendAt) {
        const initialAt = new Date(scheduleConfig.initialSendAt);
        const res = await tx.send.updateMany({
          where: { campaignId: id, stepIndex: 0, status: "PENDING" },
          data: { scheduledFor: initialAt },
        });
        updatedInitial = res.count;
        await tx.campaignRecipientState.updateMany({
          where: { campaignId: id, state: "PENDING_INITIAL" },
          data: { nextActionAt: initialAt },
        });
      }

      const pendingFollowUps = await tx.send.findMany({
        where: { campaignId: id, status: "PENDING", stepIndex: { gt: 0 } },
        select: { id: true, email: true, stepIndex: true },
      });

      if (pendingFollowUps.length > 0) {
        const pendingEmails = Array.from(new Set(pendingFollowUps.map((s) => s.email)));
        const [states, priorSent, seqSteps] = await Promise.all([
          tx.campaignRecipientState.findMany({
            where: { campaignId: id, email: { in: pendingEmails } },
            select: { email: true, state: true },
          }),
          tx.send.findMany({
            where: { campaignId: id, status: "SENT", email: { in: pendingEmails } },
            select: { email: true, stepIndex: true, sentAt: true, messageId: true },
          }),
          tx.campaignSequenceStep.findMany({
            where: { campaignId: id },
            select: { stepIndex: true, delayDays: true, delayBusinessDaysOnly: true },
          }),
        ]);

        const stateByEmail = new Map(states.map((s) => [s.email.toLowerCase(), s.state]));
        const sentByKey = new Map(priorSent.map((s) => [`${s.email.toLowerCase()}:${s.stepIndex}`, s]));
        const seqByIndex = new Map(seqSteps.map((s) => [s.stepIndex, s]));
        const blockedStates = new Set(["REPLY_RECEIVED", "BOUNCED", "SUPPRESSED", "CANCELLED", "COMPLETED"]);

        const cancelSendIds: string[] = [];
        const cancelEmails: string[] = [];
        const rescheduleBuckets = new Map<string, { nextAt: Date; sendIds: string[]; emails: string[] }>();

        for (const send of pendingFollowUps) {
          const emailLower = send.email.toLowerCase();
          const rState = stateByEmail.get(emailLower);
          if (rState && blockedStates.has(rState)) continue;

          const prev = sentByKey.get(`${emailLower}:${send.stepIndex - 1}`);
          if (!prev?.sentAt) continue;

          const stepCfg = scheduleConfig.steps.find((s) => s.stepIndex === send.stepIndex);
          const seqStep = seqByIndex.get(send.stepIndex);
          const nextAt = calculateStepScheduledTime({
            baseDate: prev.sentAt,
            delayDays: stepCfg?.delayDays ?? seqStep?.delayDays ?? 3,
            delayBusinessDaysOnly: stepCfg?.delayBusinessDaysOnly ?? seqStep?.delayBusinessDaysOnly ?? true,
            preferredTime: stepCfg?.preferredTime ?? "10:00",
            allowedDays: stepCfg?.allowedDays ?? DEFAULT_ALLOWED_DAYS,
            timezone: scheduleConfig.timezone,
          });

          if (isAfterEndDate(nextAt, scheduleConfig.endDate, scheduleConfig.timezone)) {
            cancelSendIds.push(send.id);
            cancelEmails.push(send.email);
          } else {
            const key = nextAt.toISOString();
            let bucket = rescheduleBuckets.get(key);
            if (!bucket) {
              bucket = { nextAt, sendIds: [], emails: [] };
              rescheduleBuckets.set(key, bucket);
            }
            bucket.sendIds.push(send.id);
            bucket.emails.push(send.email);
          }
        }

        if (cancelSendIds.length > 0) {
          const cancelled = await tx.send.updateMany({
            where: { id: { in: cancelSendIds }, status: "PENDING" },
            data: { status: "CANCELLED", skipReason: "After sequence end date" },
          });
          cancelledPastEndDate = cancelled.count;
          await tx.campaignRecipientState.updateMany({
            where: {
              campaignId: id,
              email: { in: cancelEmails },
              state: { notIn: ["REPLY_RECEIVED", "BOUNCED", "SUPPRESSED", "CANCELLED"] },
            },
            data: { state: "COMPLETED", nextActionAt: null, nextStepIndex: null },
          });
        }

        for (const bucket of rescheduleBuckets.values()) {
          const updated = await tx.send.updateMany({
            where: { id: { in: bucket.sendIds }, status: "PENDING" },
            data: { scheduledFor: bucket.nextAt },
          });
          updatedFollowUps += updated.count;
          await tx.campaignRecipientState.updateMany({
            where: {
              campaignId: id,
              email: { in: bucket.emails },
              state: { in: ["FOLLOW_UP_SCHEDULED", "AWAITING_APPROVAL", "PAUSED"] },
            },
            data: { nextActionAt: bucket.nextAt },
          });
        }
      }

      await audit(
        req,
        {
          action: "campaign.reschedule",
          entityType: "Campaign",
          entityId: id,
          metadata: {
            timezone: scheduleConfig.timezone,
            scheduleConfig,
            updatedInitial,
            updatedFollowUps,
            cancelledPastEndDate,
          },
        },
        tx
      );

      return { updatedInitial, updatedFollowUps, cancelledPastEndDate };
    },
    { timeout: 60_000, maxWait: 10_000 }
  );
}

export async function pauseCampaign(req: Request | null, id: string, reason?: string) {
  const automatic = req === null;
  const reasonCode = reason
    ? reason.includes("ALLOW_LIVE_SENDING")
      ? "LIVE_SENDING_DISABLED"
      : reason.toLowerCase().includes("sender")
      ? "SENDER_IDENTITY_BLOCKED"
      : reason.toLowerCase().includes("mailbox")
      ? "MAILBOX_ACCESS_BLOCKED"
      : "SYSTEM_PAUSE"
    : "MANUAL_PAUSE";
  console.info(
    "[campaign] pause",
    JSON.stringify({
      campaignId: id,
      liveSendingEnabled: !liveSendingBlocker(),
      env: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
      pauseSource: automatic ? "worker" : "api",
      reasonCode,
      automatic,
    })
  );
  await prisma.$transaction(async (tx) => {
    await transition(tx, id, ["SENDING"], { status: "PAUSED", pausedReason: reason ?? null }, "Only a campaign that is sending can be paused.");
    await audit(req, { action: reason ? "campaign.auto_pause" : "campaign.pause", entityType: "Campaign", entityId: id, metadata: reason ? { reason, reasonCode, automatic } : { reasonCode, automatic } }, tx);
  });
}

export async function resumeCampaign(req: Request, id: string) {
  const blocker = liveSendingBlocker();
  console.info(
    "[campaign] resume attempt",
    JSON.stringify({
      campaignId: id,
      liveSendingEnabled: !blocker,
      env: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
      userId: req.user?.id ?? null,
    })
  );
  if (blocker) throw AppError.conflict("LIVE_SENDING_LOCKED", blocker);
  await requireCampaignMailbox(id);
  await prisma.$transaction(async (tx) => {
    await transition(tx, id, ["PAUSED"], { status: "SENDING", pausedReason: null }, "Only a paused campaign can be resumed.");
    await audit(req, { action: "campaign.resume", entityType: "Campaign", entityId: id }, tx);
  });
}

export async function reassignCampaign(
  req: Request,
  id: string,
  input: {
    ownerUserId?: string;
    mailboxId?: string | null;
    outreachIdentityId?: string | null;
    fromName?: string | null;
    replyTo?: string | null;
    approveReplyTo?: boolean;
    reason?: string;
  }
) {
  if (req.user?.role !== "FOUNDER") {
    throw AppError.forbidden("FOUNDER_ONLY", "Only the Founder can reassign campaign ownership or sender configuration.");
  }

  await prisma.$transaction(async (tx) => {
    const locked = await lockCampaignForUpdate(tx, id);
    if (locked.status !== "DRAFT") {
      throw AppError.conflict(
        "INVALID_STATUS",
        "Only draft campaigns can be reassigned. Withdraw or duplicate the campaign first."
      );
    }

    const campaign = await tx.campaign.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        status: true,
        createdById: true,
        mailboxId: true,
        outreachIdentityId: true,
        fromName: true,
        fromEmail: true,
        replyTo: true,
      },
    });
    if (!campaign) throw AppError.notFound("CAMPAIGN_NOT_FOUND", "That campaign no longer exists.");

    const targetOwnerId = input.ownerUserId ?? campaign.createdById;
    if (!targetOwnerId) {
      throw AppError.badRequest("OWNER_REQUIRED", "A target owner user is required.");
    }
    const targetOwner = await tx.user.findUnique({
      where: { id: targetOwnerId },
      select: { id: true, name: true, role: true, status: true },
    });
    if (!targetOwner || targetOwner.status !== "ACTIVE") {
      throw AppError.badRequest("OWNER_INACTIVE", "Target campaign owner must be an active user.");
    }

    const ownerChanged = targetOwner.id !== campaign.createdById;
    let resolvedSender: Awaited<ReturnType<typeof resolveAndValidateCampaignSender>> | null = null;
    if (ownerChanged || input.mailboxId !== undefined || input.outreachIdentityId !== undefined || input.fromName !== undefined || input.replyTo !== undefined) {
      resolvedSender = await resolveAndValidateCampaignSender({
        user: { id: targetOwner.id, role: targetOwner.role as any, name: targetOwner.name },
        mailboxId: input.mailboxId !== undefined ? input.mailboxId : campaign.mailboxId,
        outreachIdentityId:
          input.outreachIdentityId !== undefined
            ? input.outreachIdentityId
            : ownerChanged
            ? null
            : campaign.outreachIdentityId,
        fromName: input.fromName !== undefined ? input.fromName : targetOwner.name,
        fromEmail: null,
        replyTo: input.replyTo !== undefined ? input.replyTo : campaign.replyTo,
        approveReplyTo: input.approveReplyTo,
      });
    }

    await tx.campaign.update({
      where: { id },
      data: {
        createdById: targetOwner.id,
        ...(resolvedSender
          ? {
              mailboxId: resolvedSender.mailboxId,
              outreachIdentityId: resolvedSender.outreachIdentityId,
              fromName: resolvedSender.fromName,
              fromEmail: resolvedSender.fromEmail,
              replyTo: resolvedSender.replyTo,
              replyToApprovedById: resolvedSender.replyToApprovedById,
              replyToApprovedAt: resolvedSender.replyToApprovedAt,
            }
          : {}),
      },
    });
    await audit(
      req,
      {
        action: "campaign.reassign",
        entityType: "Campaign",
        entityId: id,
        metadata: {
          previousOwnerId: campaign.createdById,
          newOwnerId: targetOwner.id,
          mailboxId: resolvedSender?.mailboxId ?? campaign.mailboxId,
          outreachIdentityId: resolvedSender?.outreachIdentityId ?? campaign.outreachIdentityId,
          reason: input.reason ?? "Founder governance reassignment",
        },
      },
      tx
    );
  });
}

export async function cancelCampaign(req: Request, id: string) {
  await prisma.$transaction(async (tx) => {
    await transition(tx, id, ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SENDING", "PAUSED"], { status: "CANCELLED", cancelledAt: new Date() }, "This campaign has already finished.");

    // Acquire per-(campaignId, email) recipient locks in deterministic sorted order so
    // cancellation serializes cleanly with onStepSent and dispatch-start.
    const [pendingSends, activeStates] = await Promise.all([
      tx.send.findMany({
        where: {
          campaignId: id,
          OR: [{ status: "PENDING" }, { status: "CLAIMED", dispatchStartedAt: null }],
        },
        select: { email: true },
      }),
      tx.campaignRecipientState.findMany({
        where: {
          campaignId: id,
          state: { in: ["PENDING_INITIAL", "INITIAL_SENT", "FOLLOW_UP_SCHEDULED", "AWAITING_APPROVAL", "PAUSED"] },
        },
        select: { email: true },
      }),
    ]);
    const sortedEmails = Array.from(
      new Set([
        ...pendingSends.map((s) => s.email.toLowerCase()),
        ...activeStates.map((s) => s.email.toLowerCase()),
      ])
    ).sort();
    for (const email of sortedEmails) {
      await acquireRecipientLock(tx, id, email);
    }

    // Preserve in-flight sends (`CLAIMED` with `dispatchStartedAt IS NOT NULL`) to finish and record honestly.
    const cancelled = await tx.send.updateMany({
      where: {
        campaignId: id,
        OR: [{ status: "PENDING" }, { status: "CLAIMED", dispatchStartedAt: null }],
      },
      data: { status: "CANCELLED", skipReason: "Campaign cancelled" },
    });
    await tx.campaignRecipientState.updateMany({
      where: {
        campaignId: id,
        state: { in: ["PENDING_INITIAL", "INITIAL_SENT", "FOLLOW_UP_SCHEDULED", "AWAITING_APPROVAL", "PAUSED"] },
      },
      data: {
        state: "CANCELLED",
        cancelledReason: "Campaign cancelled",
        nextActionAt: null,
        nextStepIndex: null,
      },
    });
    await audit(req, { action: "campaign.cancel", entityType: "Campaign", entityId: id, metadata: { unsent: cancelled.count } }, tx);
  });
}

export async function retryFailed(req: Request, id: string) {
  const campaign = await getCampaignOr404(id);
  if (!["SENDING", "PAUSED", "COMPLETED"].includes(campaign.status)) {
    throw AppError.conflict("INVALID_STATUS", "Failed messages can be retried once a campaign has started.");
  }
  if (campaign.status === "COMPLETED") {
    const blocker = liveSendingBlocker();
    if (blocker) throw AppError.conflict("LIVE_SENDING_LOCKED", blocker);
    await requireCampaignMailbox(id);
  }
  return prisma.$transaction(async (tx) => {
    const requeued = await tx.send.updateMany({ where: { campaignId: id, status: "FAILED" }, data: { status: "PENDING", dispatchStartedAt: null, lastError: null } });
    if (requeued.count === 0) throw AppError.badRequest("NOTHING_TO_RETRY", "There are no failed messages to retry.");
    if (campaign.status === "COMPLETED") {
      await transition(tx, id, ["COMPLETED"], { status: "SENDING", completedAt: null }, "The campaign changed; refresh and try again.");
    }
    await audit(req, { action: "campaign.retry_failed", entityType: "Campaign", entityId: id, metadata: { count: requeued.count } }, tx);
    return requeued.count;
  });
}

/** A person decides what happened to a message whose handoff was interrupted */
export async function resolveUnknown(req: Request, campaignId: string, sendId: string, outcome: "sent" | "retry") {
  await prisma.$transaction(async (tx) => {
    const send = await tx.send.findFirst({ where: { id: sendId, campaignId } });
    if (!send) throw AppError.notFound("SEND_NOT_FOUND", "That message no longer exists.");
    const updated = await tx.send.updateMany({
      where: { id: sendId, status: "UNKNOWN" },
      data: outcome === "sent" ? { status: "SENT", sentAt: send.claimedAt ?? new Date() } : { status: "PENDING", dispatchStartedAt: null },
    });
    if (updated.count !== 1) throw AppError.conflict("INVALID_STATUS", "This message has already been resolved.");
    if (outcome === "retry") {
      await tx.campaign.updateMany({ where: { id: campaignId, status: "COMPLETED" }, data: { status: "SENDING", completedAt: null } });
    }
    await audit(req, { action: outcome === "sent" ? "send.mark_sent" : "send.retry_unknown", entityType: "Send", entityId: sendId, metadata: { email: send.email, campaignId } }, tx);
  });
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Test send (strictly safe: internal allowlist only, suppression check, dry run support)
// ---------------------------------------------------------------------------

export const PERMITTED_TEST_RECIPIENTS = [
  "s265.frank@gmail.com",
  "aves7203@gmail.com",
] as const;

export function getPermittedTestRecipients(): string[] {
  if (process.env.ALLOWED_TEST_RECIPIENTS) {
    return process.env.ALLOWED_TEST_RECIPIENTS.split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }
  if (process.env.NODE_ENV === "test") {
    return [...PERMITTED_TEST_RECIPIENTS, "qa@focusrealm.test"];
  }
  return [...PERMITTED_TEST_RECIPIENTS];
}

export function isPermittedTestRecipient(email: string): boolean {
  const allowed = getPermittedTestRecipients();
  if (allowed.includes("*")) return true;
  return allowed.includes(email.toLowerCase().trim());
}

export async function sendTest(
  req: Request,
  id: string,
  to: string[],
  contactId?: string,
  options?: { dryRun?: boolean }
) {
  const normalizedTo = [...new Set(to.map((e) => e.trim().toLowerCase()))];
  const disallowed = normalizedTo.filter((e) => !isPermittedTestRecipient(e));
  if (disallowed.length > 0) {
    throw AppError.badRequest(
      "TEST_RECIPIENT_NOT_ALLOWED",
      `Test sending is restricted to permitted test recipients only (${PERMITTED_TEST_RECIPIENTS.join(", ")}). Disallowed: ${disallowed.join(", ")}`
    );
  }

  // Check suppression list for test recipients
  const activeSuppressions = await prisma.suppressionEntry.findMany({
    where: {
      email: { in: normalizedTo },
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    select: { email: true, reason: true },
  });
  const suppressedMap = new Map(activeSuppressions.map((s) => [s.email.toLowerCase(), s.reason]));

  const campaign = await getCampaignOr404(id);
  const authority = options?.dryRun
    ? null
    : await revalidateSendAuthority({
        campaign,
        initiatedByUserId: req.user?.id ?? campaign.createdById,
      });
  if (!options?.dryRun && authority && !authority.ok) {
    throw AppError.conflict("MAILBOX_NOT_CONFIGURED", authority.reason);
  }

  const membership = await prisma.listMembership.findFirst({
    where: { contactListId: campaign.contactListId, ...(contactId ? { contactId } : {}) },
    include: { contact: true },
    orderBy: { addedAt: "asc" },
  });
  if (contactId && !membership) throw AppError.badRequest("NOT_A_RECIPIENT", "That contact isn't on this campaign's list.");

  // Multi-template resolution for test send
  const eligibleTemplates = campaign.campaignTemplates.length
    ? campaign.campaignTemplates.map((ct) => ({
        id: ct.template.id,
        name: ct.template.name,
        subject: ct.template.subject,
        bodyHtml: ct.template.bodyHtml,
        bodyText: ct.template.bodyText,
        version: ct.template.version,
        attachments: storedAttachments(ct.template.attachments),
        isFallback: ct.isFallback,
        priority: ct.priority,
      }))
    : [
        {
          id: campaign.template.id,
          name: campaign.template.name,
          subject: campaign.subject || campaign.template.subject,
          bodyHtml: campaign.bodyHtml || campaign.template.bodyHtml,
          bodyText: campaign.bodyText || campaign.template.bodyText,
          version: campaign.template.version,
          attachments: storedAttachments(campaign.template.attachments),
          isFallback: true,
          priority: 0,
        },
      ];

  let selectedTemplate: {
    id: string;
    name: string;
    subject: string;
    bodyHtml: string;
    bodyText?: string | null;
    version: number;
    attachments?: StoredTemplateAttachment[];
  } = eligibleTemplates[0]!;
  let assignmentExplanation = "Default template";
  let assignmentSource: "SEQUENCE" | "RULE" | "OVERRIDE" | "FALLBACK" = "SEQUENCE";

  const testSequenceSteps: SequenceStepTemplateEntry[] = campaign.sequenceSteps.map((st) => ({
    stepIndex: st.stepIndex,
    templateId: st.templateId,
    template: st.template
      ? {
          id: st.template.id,
          name: st.template.name,
          subject: st.template.subject,
          bodyHtml: st.template.bodyHtml,
          bodyText: st.template.bodyText,
          version: st.template.version,
          attachments: storedAttachments(st.template.attachments),
          isFallback: false,
        }
      : null,
    purpose: st.purpose,
    delayDays: st.delayDays,
    delayBusinessDaysOnly: st.delayBusinessDaysOnly,
  }));

  const testDefaultTemplate: EligibleTemplate = {
    id: campaign.template.id,
    name: campaign.template.name,
    subject: campaign.subject || campaign.template.subject,
    bodyHtml: campaign.bodyHtml || campaign.template.bodyHtml,
    bodyText: campaign.bodyText || campaign.template.bodyText,
    version: campaign.template.version,
    attachments: storedAttachments(campaign.template.attachments),
    isFallback: true,
  };

  const testSelection = resolveCampaignTemplateForStep({
    sequenceStep: 0,
    defaultTemplateId: campaign.templateId,
    defaultTemplate: testDefaultTemplate,
    eligibleTemplates,
    sequenceSteps: testSequenceSteps,
    rules: campaign.rules.map((r) => ({
      id: r.id,
      templateId: r.templateId,
      priority: r.priority,
      hotelSegment: r.hotelSegment,
      contactPersona: r.contactPersona,
      requiresVerified: r.requiresVerified,
      minConfidence: r.minConfidence,
      city: r.city,
      description: r.description,
    })),
    overrides: new Map(
      campaign.recipientOverrides.map((o) => [
        o.contactId,
        { contactId: o.contactId, templateId: o.templateId, reason: o.reason },
      ])
    ),
    recipient: membership?.contact
      ? {
          id: membership.contact.id,
          email: membership.contact.email,
          firstName: membership.contact.firstName,
          lastName: membership.contact.lastName,
          company: membership.contact.company,
          title: membership.contact.title,
          hotelSegment: membership.contact.hotelSegment,
          hotelSegmentConfidence: membership.contact.hotelSegmentConfidence,
          hotelSegmentStatus: membership.contact.hotelSegmentStatus,
          contactPersona: membership.contact.contactPersona,
          contactPersonaConfidence: membership.contact.contactPersonaConfidence,
          contactPersonaStatus: membership.contact.contactPersonaStatus,
          customFields:
            typeof membership.contact.customFields === "object" && membership.contact.customFields !== null
              ? (membership.contact.customFields as Record<string, string>)
              : {},
        }
      : null,
  });
  selectedTemplate = testSelection.template;
  assignmentExplanation = testSelection.explanation;
  assignmentSource = testSelection.assignmentSource;

  const parts: TemplateParts = {
    subject: selectedTemplate.subject,
    bodyHtml: selectedTemplate.bodyHtml,
    bodyText: selectedTemplate.bodyText,
  };

  const errors = validateTemplate(parts);
  if (errors.length) throw AppError.badRequest("TEMPLATE_INVALID", `Fix the template first: ${errors[0]}`);

  const data = membership
    ? contactMergeData(membership.contact)
    : {
        firstName: "Alex",
        lastName: "Sample",
        fullName: "Alex Sample",
        company: "Sample Hotel Group",
        email: normalizedTo[0] ?? "test@example.com",
        hotelSegment: "Luxury Hotel",
        contactPersona: "General Manager",
      };

  const rendered = renderEmail(parts, data);
  const content = withFooter(rendered.html, rendered.text, unsubscribeUrl("test-preview"), campaign.fromName);

  const results: { to: string; ok: boolean; error?: string; suppressed?: boolean }[] = [];

  // Dry run mode returns rendered preview and recipients without dispatching SMTP
  if (options?.dryRun) {
    for (const address of normalizedTo) {
      if (suppressedMap.has(address)) {
        results.push({ to: address, ok: false, suppressed: true, error: `Suppressed: ${suppressedMap.get(address)}` });
      } else {
        results.push({ to: address, ok: true });
      }
    }
    return {
      dryRun: true,
      recipientCount: normalizedTo.length,
      allowedRecipients: normalizedTo,
      results,
      renderedFor: membership?.contact.email ?? "sample recipient",
      template: {
        id: selectedTemplate.id,
        name: selectedTemplate.name,
        version: selectedTemplate.version,
        assignmentSource,
        assignmentExplanation,
      },
      rendered: {
        subject: `[Test] ${rendered.subject}`,
        html: content.html,
        text: content.text,
      },
      missingFields: rendered.missingFields,
    };
  }

  // Live test send
  const transport = getTransport(authority && authority.ok ? authority.mailbox : undefined);
  let testAttachments: { filename: string; contentType: string; content: Buffer }[] = [];
  if (selectedTemplate.attachments?.length) {
    try {
      testAttachments = await Promise.all(
        selectedTemplate.attachments.map(async (a) => ({
          filename: a.name,
          contentType: a.contentType,
          content: await downloadTemplateAttachment(a.storageKey),
        }))
      );
    } catch (attErr) {
      console.warn("[campaign] could not load template attachments for test send:", (attErr as Error).message);
    }
  }

  for (const address of normalizedTo) {
    if (suppressedMap.has(address)) {
      results.push({ to: address, ok: false, suppressed: true, error: `Recipient is suppressed (${suppressedMap.get(address)})` });
      continue;
    }
    try {
      await transport.send({
        to: address,
        subject: `[Test] ${rendered.subject}`,
        html: content.html,
        text: content.text,
        fromName: authority && authority.ok ? authority.snapshot.fromNameSnapshot : campaign.fromName,
        fromEmail: authority && authority.ok ? authority.snapshot.fromEmailSnapshot : campaign.fromEmail,
        replyTo: authority && authority.ok ? authority.snapshot.replyToSnapshot : campaign.replyTo,
        attachments: testAttachments.length > 0 ? testAttachments : undefined,
        headers: { "X-FR-Test": "true", ...unsubscribeHeaders(unsubscribeUrl("test-preview")) },
      });
      results.push({ to: address, ok: true });
    } catch (err) {
      results.push({ to: address, ok: false, error: (err as Error).message.slice(0, 300) });
    }
  }

  await audit(req, {
    action: "campaign.test_send",
    entityType: "Campaign",
    entityId: id,
    metadata: {
      to: normalizedTo,
      renderedFor: membership?.contact.email ?? "sample data",
      template: selectedTemplate.name,
      failed: results.filter((r) => !r.ok).length,
    },
  });

  return {
    dryRun: false,
    recipientCount: normalizedTo.length,
    results,
    renderedFor: membership?.contact.email ?? null,
    template: {
      id: selectedTemplate.id,
      name: selectedTemplate.name,
      version: selectedTemplate.version,
      assignmentSource,
      assignmentExplanation,
    },
    rendered: {
      subject: `[Test] ${rendered.subject}`,
      html: content.html,
      text: content.text,
    },
    missingFields: rendered.missingFields,
  };
}

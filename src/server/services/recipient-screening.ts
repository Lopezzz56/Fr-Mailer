// Stage 1 Smart Recipient Screening Service.
// Screens campaign recipients against organisation-wide history (ALWAYS excluding the current campaign),
// persists decisions/acknowledgements/overrides, detects stale evidence, and powers approval & pre-send guards.
import crypto from "crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { Request } from "express";
import prisma from "../db.js";
import { AppError } from "../middleware/error-handler.js";
import { audit } from "../lib/audit.js";
import { acquireRecipientLock } from "../lib/recipient-lock.js";
import {
  ACTIVE_CONVERSATION_STATUSES,
  GENUINELY_ACTIVE_CAMPAIGN_STATUSES,
  GENUINELY_ACTIVE_SEQUENCE_STATES,
  canRoleOverrideScreeningBlock,
  canonicalEvidenceSnapshot,
  classifyScreening,
  effectiveMeetingStatus,
  isDecisionStale,
  type MeetingStatus,
  type ScreeningCategory,
  type ScreeningDecision,
  type ScreeningEvidence,
  type ScreeningSeverity,
} from "../../shared/screening.js";
import type { CampaignOutreachType } from "../../shared/types.js";

type DbClient = PrismaClient | Prisma.TransactionClient;

export function hashString(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export interface ScreenedRecipientRow {
  id: string;
  campaignId: string;
  contactId: string | null;
  email: string;
  name: string;
  severity: ScreeningSeverity;
  category: ScreeningCategory;
  reason: string;
  evidenceHash: string;
  evidence: ScreeningEvidence;
  decision: ScreeningDecision | null;
  effectiveDecision: ScreeningDecision;
  decisionReason: string | null;
  decidedById: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  stale: boolean;
  requiresAcknowledgement: boolean;
  requiresOverride: boolean;
  hardBlocked: boolean;
  screenedAt: string;
}

export interface ScreeningSummaryCounts {
  total: number;
  neverContacted: number;
  previouslyContacted: number;
  previousReplies: number;
  meetingsBooked: number;
  meetingsHeld: number;
  activeConversations: number;
  activeSequences: number;
  suppressedHardBounced: number;
  invalidEmail: number;
  included: number;
  excluded: number;
  eligible: number;
  warningAcknowledged: number;
  blocked: number;
  requiresOverride: number;
  staleCount: number;
}

export interface ScreeningResult {
  campaignId: string;
  campaignPurpose: CampaignOutreachType;
  summary: ScreeningSummaryCounts;
  rows: ScreenedRecipientRow[];
}

function emptySummary(): ScreeningSummaryCounts {
  return {
    total: 0,
    neverContacted: 0,
    previouslyContacted: 0,
    previousReplies: 0,
    meetingsBooked: 0,
    meetingsHeld: 0,
    activeConversations: 0,
    activeSequences: 0,
    suppressedHardBounced: 0,
    invalidEmail: 0,
    included: 0,
    excluded: 0,
    eligible: 0,
    warningAcknowledged: 0,
    blocked: 0,
    requiresOverride: 0,
    staleCount: 0,
  };
}

function validateEmailFormat(email: string): string | null {
  const trimmed = (email ?? "").trim();
  if (!trimmed) return "Missing email address";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return "Malformed email address";
  return null;
}

/**
 * Computes organisation-wide screening evidence for a batch of emails,
 * ALWAYS excluding records belonging to `currentCampaignId`.
 */
export async function loadScreeningEvidenceBatch(
  db: DbClient,
  params: {
    emails: string[];
    currentCampaignId: string;
    currentCampaignOwnerId: string | null;
    currentPurpose: CampaignOutreachType;
    invalidReasons?: Map<string, string>;
  }
): Promise<Map<string, ScreeningEvidence>> {
  const lowerEmails = [...new Set(params.emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  const result = new Map<string, ScreeningEvidence>();
  for (const em of lowerEmails) {
    result.set(em, {
      invalidReason: params.invalidReasons?.get(em) ?? validateEmailFormat(em),
      activeSequences: [],
      hasSamePurposeContact: false,
      hasDiffPurposeContact: false,
    });
  }
  if (!lowerEmails.length) return result;

  const now = new Date();
  const [suppressions, sends, conversations, sequenceStates] = await Promise.all([
    db.suppressionEntry.findMany({
      where: {
        email: { in: lowerEmails },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      select: { id: true, email: true, reason: true, createdAt: true },
    }),
    db.send.findMany({
      where: {
        email: { in: lowerEmails },
        campaignId: { not: params.currentCampaignId },
        OR: [{ status: "SENT" }, { bouncedAt: { not: null } }, { repliedAt: { not: null } }],
      },
      select: {
        id: true,
        email: true,
        campaignId: true,
        fromEmailSnapshot: true,
        sentAt: true,
        bouncedAt: true,
        repliedAt: true,
        createdAt: true,
        campaign: {
          select: {
            id: true,
            name: true,
            outreachType: true,
            createdById: true,
            createdBy: { select: { name: true } },
          },
        },
      },
      orderBy: [{ sentAt: "desc" }, { createdAt: "desc" }],
    }),
    db.conversation.findMany({
      where: {
        recipientEmail: { in: lowerEmails },
        campaignId: { not: params.currentCampaignId },
      },
      select: {
        id: true,
        recipientEmail: true,
        campaignId: true,
        status: true,
        ownerId: true,
        meetingAt: true,
        meetingStatus: true,
        meetingNotes: true,
        lastMessageAt: true,
        owner: { select: { name: true } },
        campaign: { select: { name: true } },
      },
      orderBy: { lastMessageAt: "desc" },
    }),
    db.campaignRecipientState.findMany({
      where: {
        email: { in: lowerEmails },
        campaignId: { not: params.currentCampaignId },
        state: { in: [...GENUINELY_ACTIVE_SEQUENCE_STATES] as any },
        campaign: { status: { in: [...GENUINELY_ACTIVE_CAMPAIGN_STATUSES] as any } },
      },
      select: {
        id: true,
        email: true,
        campaignId: true,
        state: true,
        campaign: {
          select: {
            name: true,
            outreachType: true,
            status: true,
            createdById: true,
            createdBy: { select: { name: true } },
          },
        },
      },
    }),
  ]);

  for (const s of suppressions) {
    const ev = result.get(s.email.toLowerCase());
    if (ev && !ev.suppression) {
      ev.suppression = { id: s.id, reason: s.reason, createdAt: s.createdAt.toISOString() };
    }
  }

  for (const sd of sends) {
    const ev = result.get(sd.email.toLowerCase());
    if (!ev) continue;
    if (sd.bouncedAt && !ev.hardBounce) {
      ev.hardBounce = {
        sendId: sd.id,
        campaignId: sd.campaignId,
        campaignName: sd.campaign.name,
        occurredAt: sd.bouncedAt.toISOString(),
      };
    }
    if (sd.repliedAt && !ev.latestReply) {
      ev.latestReply = {
        sendId: sd.id,
        campaignId: sd.campaignId,
        campaignName: sd.campaign.name,
        campaignPurpose: sd.campaign.outreachType as CampaignOutreachType,
        ownerName: sd.campaign.createdBy?.name ?? null,
        repliedAt: sd.repliedAt.toISOString(),
      };
    }
    if (sd.sentAt) {
      if (sd.campaign.outreachType === params.currentPurpose) ev.hasSamePurposeContact = true;
      else ev.hasDiffPurposeContact = true;
      if (!ev.latestSend) {
        ev.latestSend = {
          sendId: sd.id,
          campaignId: sd.campaignId,
          campaignName: sd.campaign.name,
          campaignPurpose: sd.campaign.outreachType as CampaignOutreachType,
          ownerId: sd.campaign.createdById,
          ownerName: sd.campaign.createdBy?.name ?? null,
          fromEmail: sd.fromEmailSnapshot ?? null,
          sentAt: sd.sentAt.toISOString(),
          replied: Boolean(sd.repliedAt),
          bounced: Boolean(sd.bouncedAt),
        };
      }
    }
  }

  for (const cv of conversations) {
    const ev = result.get(cv.recipientEmail.toLowerCase());
    if (!ev) continue;
    const mStatus = effectiveMeetingStatus({
      status: cv.status,
      meetingAt: cv.meetingAt,
      meetingStatus: (cv.meetingStatus as MeetingStatus | null) ?? null,
    });
    if (mStatus && (!ev.latestMeeting || (mStatus === "BOOKED" && ev.latestMeeting.status !== "BOOKED"))) {
      ev.latestMeeting = {
        conversationId: cv.id,
        campaignId: cv.campaignId,
        campaignName: cv.campaign.name,
        status: mStatus,
        meetingAt: cv.meetingAt ? cv.meetingAt.toISOString() : null,
        meetingNotes: cv.meetingNotes ?? null,
      };
    }
    if (ACTIVE_CONVERSATION_STATUSES.has(cv.status) && !ev.activeConversation) {
      ev.activeConversation = {
        conversationId: cv.id,
        campaignId: cv.campaignId,
        campaignName: cv.campaign.name,
        status: cv.status,
        ownerId: cv.ownerId,
        ownerName: cv.owner?.name ?? null,
        lastMessageAt: cv.lastMessageAt.toISOString(),
      };
    }
  }

  for (const st of sequenceStates) {
    const ev = result.get(st.email.toLowerCase());
    if (!ev) continue;
    const isOwn = Boolean(
      params.currentCampaignOwnerId && st.campaign.createdById === params.currentCampaignOwnerId
    );
    ev.activeSequences.push({
      stateId: st.id,
      campaignId: st.campaignId,
      campaignName: st.campaign.name,
      campaignPurpose: st.campaign.outreachType as CampaignOutreachType,
      campaignStatus: st.campaign.status,
      ownerId: st.campaign.createdById,
      ownerName: st.campaign.createdBy?.name ?? null,
      state: st.state,
      isOwnCampaign: isOwn,
    });
  }

  return result;
}

/**
 * Screens all recipients in a campaign's attached ContactList, persists screening rows
 * without wiping valid non-stale decisions, and marks stale decisions clearly.
 */
export async function screenCampaignRecipients(
  campaignId: string,
  db: DbClient = prisma
): Promise<ScreeningResult> {
  const campaign = await db.campaign.findUnique({
    where: { id: campaignId },
    select: {
      id: true,
      contactListId: true,
      outreachType: true,
      createdById: true,
    },
  });
  if (!campaign) throw AppError.notFound("CAMPAIGN_NOT_FOUND", "That campaign no longer exists.");

  const currentPurpose = campaign.outreachType as CampaignOutreachType;
  const members = await db.listMembership.findMany({
    where: { contactListId: campaign.contactListId },
    include: {
      contact: {
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          emailVerificationStatus: true,
          emailVerificationReason: true,
        },
      },
    },
    orderBy: { addedAt: "asc" },
  });

  const invalidReasons = new Map<string, string>();
  for (const m of members) {
    const fmtErr = validateEmailFormat(m.contact.email);
    if (fmtErr) {
      invalidReasons.set(m.contact.email.toLowerCase(), fmtErr);
    } else if (m.contact.emailVerificationStatus === "INVALID") {
      invalidReasons.set(
        m.contact.email.toLowerCase(),
        m.contact.emailVerificationReason || "Invalid / undeliverable email address"
      );
    }
  }

  const emails = members.map((m) => m.contact.email);
  const evidenceByEmail = await loadScreeningEvidenceBatch(db, {
    emails,
    currentCampaignId: campaign.id,
    currentCampaignOwnerId: campaign.createdById,
    currentPurpose,
    invalidReasons,
  });

  const existingRows = await db.campaignRecipientScreening.findMany({
    where: { campaignId: campaign.id },
    include: { decidedBy: { select: { name: true } } },
  });
  const existingByEmail = new Map(existingRows.map((r) => [r.email.toLowerCase(), r]));

  const summary = emptySummary();
  const rows: ScreenedRecipientRow[] = [];
  const activeEmails = new Set<string>();
  const now = new Date();

  interface ComputedScreening {
    contact: (typeof members)[number]["contact"];
    emailLower: string;
    evidence: ScreeningEvidence;
    classification: ReturnType<typeof classifyScreening>;
    evidenceHash: string;
    prev: (typeof existingRows)[number] | undefined;
    stale: boolean;
    persistedDecision: ScreeningDecision | null;
    needsCreate: boolean;
    needsUpdate: boolean;
  }

  const computed: ComputedScreening[] = [];
  for (const { contact } of members) {
    const emailLower = contact.email.toLowerCase();
    activeEmails.add(emailLower);
    const evidence = evidenceByEmail.get(emailLower) ?? {
      activeSequences: [],
      hasSamePurposeContact: false,
      hasDiffPurposeContact: false,
    };
    const classification = classifyScreening(evidence, currentPurpose);
    const evidenceHash = hashString(canonicalEvidenceSnapshot(evidence, currentPurpose));
    const prev = existingByEmail.get(emailLower);

    const stale = prev
      ? isDecisionStale({
          decision: prev.decision as ScreeningDecision | null,
          decidedEvidenceHash: prev.decidedEvidenceHash,
          decidedPurpose: prev.decidedPurpose as CampaignOutreachType | null,
          currentEvidenceHash: evidenceHash,
          currentPurpose,
        })
      : false;

    // Hard-blocks always remain EXCLUDE and cannot be overridden or acknowledged
    const persistedDecision =
      classification.severity === "HARD_BLOCK" ? "EXCLUDE" : ((prev?.decision as ScreeningDecision | null) ?? null);

    const needsCreate = !prev;
    const needsUpdate = Boolean(
      prev &&
        (prev.contactId !== contact.id ||
          prev.severity !== classification.severity ||
          prev.category !== classification.category ||
          prev.reason !== classification.reason ||
          prev.evidenceHash !== evidenceHash ||
          prev.campaignPurpose !== currentPurpose ||
          (prev.decision as ScreeningDecision | null) !== persistedDecision ||
          prev.stale !== stale)
    );

    computed.push({
      contact,
      emailLower,
      evidence,
      classification,
      evidenceHash,
      prev,
      stale,
      persistedDecision,
      needsCreate,
      needsUpdate,
    });
  }

  // Coordinate ALL screening writes (createMany, update, deleteMany) under deterministic sorted
  // per-(campaignId, email) advisory locks so concurrent rescreen, EXCLUDE, ACKNOWLEDGE,
  // OVERRIDE, removal, and re-add operations cannot overwrite newer decisions or produce
  // inconsistent state.
  const toCreate = computed.filter((c) => c.needsCreate);
  const toUpdate = computed.filter((c) => c.needsUpdate && c.prev);
  const removedEmails = existingRows
    .map((r) => r.email)
    .filter((em) => !activeEmails.has(em.toLowerCase()));

  const runScreeningWrites = async (tx: Prisma.TransactionClient | PrismaClient) => {
    const affectedEmails = Array.from(
      new Set([
        ...toCreate.map((c) => c.emailLower),
        ...toUpdate.map((c) => c.emailLower),
        ...removedEmails.map((em) => em.toLowerCase()),
      ])
    ).sort();
    for (const email of affectedEmails) {
      await acquireRecipientLock(tx as typeof prisma, campaign.id, email);
    }

    // Batch-insert new screening rows (skipDuplicates preserves any concurrent row)
    for (let i = 0; i < toCreate.length; i += 500) {
      const chunk = toCreate.slice(i, i + 500);
      await tx.campaignRecipientScreening.createMany({
        data: chunk.map((c) => ({
          campaignId: campaign.id,
          contactId: c.contact.id,
          email: c.contact.email,
          severity: c.classification.severity,
          category: c.classification.category,
          reason: c.classification.reason,
          evidenceHash: c.evidenceHash,
          evidence: c.evidence as unknown as Prisma.InputJsonValue,
          campaignPurpose: currentPurpose,
          decision: c.classification.severity === "HARD_BLOCK" ? "EXCLUDE" : null,
          stale: false,
          screenedAt: now,
        })),
        skipDuplicates: true,
      });
    }

    // Re-read changed rows under lock and preserve ALL explicit user decisions
    // (EXCLUDE, ACKNOWLEDGE, OVERRIDE), applying evidence freshness checks accurately.
    if (toUpdate.length > 0) {
      const freshRows = await tx.campaignRecipientScreening.findMany({
        where: { id: { in: toUpdate.map((c) => c.prev!.id) } },
        select: {
          id: true,
          decision: true,
          decidedEvidenceHash: true,
          decidedPurpose: true,
        },
      });
      const freshById = new Map(freshRows.map((r) => [r.id, r]));

      for (let i = 0; i < toUpdate.length; i += 200) {
        const chunk = toUpdate.slice(i, i + 200);
        await Promise.all(
          chunk.map((c) => {
            const fresh = freshById.get(c.prev!.id);
            const latestDecision = (fresh?.decision ?? null) as ScreeningDecision | null;
            let safeDecision: ScreeningDecision | null = c.persistedDecision;
            let safeStale = c.stale;

            if (c.classification.severity === "HARD_BLOCK") {
              safeDecision = "EXCLUDE";
              safeStale = false;
            } else if (latestDecision === "EXCLUDE") {
              safeDecision = "EXCLUDE";
              safeStale = false;
            } else if (latestDecision === "ACKNOWLEDGE" || latestDecision === "OVERRIDE") {
              safeDecision = latestDecision;
              safeStale = isDecisionStale({
                decision: latestDecision,
                decidedEvidenceHash: fresh?.decidedEvidenceHash ?? null,
                decidedPurpose: (fresh?.decidedPurpose as CampaignOutreachType | null) ?? null,
                currentEvidenceHash: c.evidenceHash,
                currentPurpose,
              });
            }

            return tx.campaignRecipientScreening.update({
              where: { id: c.prev!.id },
              data: {
                contactId: c.contact.id,
                severity: c.classification.severity,
                category: c.classification.category,
                reason: c.classification.reason,
                evidenceHash: c.evidenceHash,
                evidence: c.evidence as unknown as Prisma.InputJsonValue,
                campaignPurpose: currentPurpose,
                decision: safeDecision,
                stale: safeStale,
                screenedAt: now,
              },
            });
          })
        );
      }
    }

    // Re-verify removed emails are still absent from the campaign list under lock
    if (removedEmails.length > 0) {
      const readded = await tx.listMembership.findMany({
        where: {
          contactListId: campaign.contactListId,
          contact: { email: { in: removedEmails } },
        },
        select: { contact: { select: { email: true } } },
      });
      const readdedSet = new Set(readded.map((m) => m.contact.email.toLowerCase()));
      const safeToDelete = removedEmails.filter((em) => !readdedSet.has(em.toLowerCase()));
      if (safeToDelete.length > 0) {
        await tx.campaignRecipientScreening.deleteMany({
          where: { campaignId: campaign.id, email: { in: safeToDelete } },
        });
      }
    }
  };

  if (db === prisma && typeof prisma.$transaction === "function") {
    await prisma.$transaction((tx) => runScreeningWrites(tx));
  } else {
    await runScreeningWrites(db);
  }

  // Fetch IDs for newly inserted rows in a single query
  const createdByEmail = new Map<string, string>();
  if (toCreate.length > 0) {
    const insertedRows = await db.campaignRecipientScreening.findMany({
      where: {
        campaignId: campaign.id,
        email: { in: toCreate.map((c) => c.contact.email) },
      },
      select: { id: true, email: true },
    });
    for (const r of insertedRows) createdByEmail.set(r.email.toLowerCase(), r.id);
  }

  for (const c of computed) {
    const { contact, emailLower, evidence, classification, evidenceHash, prev, stale, persistedDecision } = c;
    const hardBlocked = classification.severity === "HARD_BLOCK";
    const validAck = persistedDecision === "ACKNOWLEDGE" && !stale;
    const validOverride = persistedDecision === "OVERRIDE" && !stale;
    const requiresAcknowledgement =
      classification.severity === "WARN" && !validAck && persistedDecision !== "EXCLUDE";
    const requiresOverride =
      classification.severity === "BLOCK" && !validOverride && persistedDecision !== "EXCLUDE";

    const effectiveDecision: ScreeningDecision = hardBlocked
      ? "EXCLUDE"
      : persistedDecision === "EXCLUDE"
      ? "EXCLUDE"
      : validOverride
      ? "OVERRIDE"
      : validAck
      ? "ACKNOWLEDGE"
      : classification.defaultDecision;

    // Update summary counts
    summary.total++;
    if (stale) summary.staleCount++;
    if (classification.category === "NEVER_CONTACTED") summary.neverContacted++;
    if (evidence.latestSend) summary.previouslyContacted++;
    if (evidence.latestReply) summary.previousReplies++;
    if (evidence.latestMeeting?.status === "BOOKED") summary.meetingsBooked++;
    if (evidence.latestMeeting?.status === "HELD") summary.meetingsHeld++;
    if (evidence.activeConversation) summary.activeConversations++;
    if (evidence.activeSequences.length > 0) summary.activeSequences++;
    if (classification.category === "INVALID_EMAIL") {
      summary.invalidEmail++;
    } else if (hardBlocked) {
      summary.suppressedHardBounced++;
    }

    if (classification.severity === "BLOCK" && !validOverride) summary.blocked++;
    if (requiresOverride) summary.requiresOverride++;
    if (validAck) summary.warningAcknowledged++;

    if (hardBlocked || requiresOverride || effectiveDecision === "EXCLUDE") {
      summary.excluded++;
    } else {
      summary.included++;
      if (!requiresAcknowledgement) summary.eligible++;
    }

    const name = [contact.firstName, contact.lastName].filter(Boolean).join(" ").trim() || contact.email;
    rows.push({
      id: prev?.id ?? createdByEmail.get(emailLower) ?? emailLower,
      campaignId: campaign.id,
      contactId: contact.id,
      email: contact.email,
      name,
      severity: classification.severity as ScreeningSeverity,
      category: classification.category as ScreeningCategory,
      reason: classification.reason,
      evidenceHash,
      evidence,
      decision: persistedDecision,
      effectiveDecision,
      decisionReason: prev?.decisionReason ?? null,
      decidedById: prev?.decidedById ?? null,
      decidedByName: prev?.decidedBy?.name ?? null,
      decidedAt: prev?.decidedAt ? prev.decidedAt.toISOString() : null,
      stale,
      requiresAcknowledgement,
      requiresOverride,
      hardBlocked,
      screenedAt: now.toISOString(),
    });
  }

  // Screening rows for removed emails were already deleted under lock above.

  return { campaignId: campaign.id, campaignPurpose: currentPurpose, summary, rows };
}

/** Records an individual or bulk screening decision with strict role & hard-block enforcement. */
export async function applyScreeningDecisions(
  req: Request,
  campaignId: string,
  input: {
    emails: string[];
    decision: ScreeningDecision;
    reason?: string | null;
  }
): Promise<{ updated: number; skippedHardBlocked: number; skippedRequiresOverride: number }> {
  const user = req.user!;
  const trimmedReason = input.reason?.trim() || null;

  if (input.decision === "OVERRIDE") {
    if (!canRoleOverrideScreeningBlock(user.role)) {
      throw AppError.forbidden(
        "SCREENING_OVERRIDE_FORBIDDEN",
        "Only Founder or Founder Office can override a blocking condition."
      );
    }
    if (!trimmedReason || trimmedReason.length < 3) {
      throw AppError.badRequest(
        "OVERRIDE_REASON_REQUIRED",
        "A written reason is required to override a blocking condition."
      );
    }
  }

  // Always refresh screening first so decisions bind to fresh evidence snapshots
  const screened = await screenCampaignRecipients(campaignId);
  const targetSet = new Set(input.emails.map((e) => e.trim().toLowerCase()));
  const targets = screened.rows.filter((r) => targetSet.has(r.email.toLowerCase()));

  let updated = 0;
  let skippedHardBlocked = 0;
  let skippedRequiresOverride = 0;
  const now = new Date();

  const eligibleTargets: typeof targets = [];
  for (const row of targets) {
    if (row.hardBlocked && input.decision !== "EXCLUDE") {
      skippedHardBlocked++;
      continue;
    }
    if (row.severity === "BLOCK" && (input.decision === "INCLUDE" || input.decision === "ACKNOWLEDGE")) {
      skippedRequiresOverride++;
      continue;
    }
    eligibleTargets.push(row);
  }

  // Group eligible targets by evidenceHash so bulk decisions run in batched updateMany queries
  // instead of N sequential updates inside a transaction (avoids P2028/P2024 pool exhaustion).
  const byHash = new Map<string, string[]>();
  for (const row of eligibleTargets) {
    const arr = byHash.get(row.evidenceHash) ?? [];
    arr.push(row.email);
    byHash.set(row.evidenceHash, arr);
  }

  await prisma.$transaction(
    async (tx) => {
      // Coordinate screening decisions with SMTP dispatch-start using deterministic sorted
      // per-(campaignId, email) advisory locks to prevent deadlocks on bulk updates.
      const lockEmails = Array.from(
        new Set(eligibleTargets.map((r) => r.email.toLowerCase().trim()))
      ).sort();
      for (const email of lockEmails) {
        await acquireRecipientLock(tx, campaignId, email);
      }

      for (const [evidenceHash, batchEmails] of byHash.entries()) {
        for (let i = 0; i < batchEmails.length; i += 500) {
          await tx.campaignRecipientScreening.updateMany({
            where: { campaignId, email: { in: batchEmails.slice(i, i + 500) } },
            data: {
              decision: input.decision,
              decisionReason: input.decision === "OVERRIDE" ? trimmedReason : null,
              decidedById: user.id,
              decidedAt: now,
              decidedEvidenceHash: evidenceHash,
              decidedPurpose: screened.campaignPurpose,
              stale: false,
            },
          });
        }
      }
      updated = eligibleTargets.length;

      if (input.decision === "OVERRIDE" && eligibleTargets.length > 0) {
        await Promise.all(
          eligibleTargets.map((row) =>
            audit(
              req,
              {
                action: "campaign.screening_override",
                entityType: "Campaign",
                entityId: campaignId,
                metadata: {
                  email: row.email,
                  contactId: row.contactId,
                  blockingCategory: row.category,
                  evidenceHash: row.evidenceHash,
                  reason: trimmedReason,
                  overrideByUserId: user.id,
                  overrideByRole: user.role,
                },
              },
              tx
            )
          )
        );
      }
    },
    { timeout: 30_000, maxWait: 10_000 }
  );

  return { updated, skippedHardBlocked, skippedRequiresOverride };
}

/**
 * Re-screens all DRAFT / PENDING_APPROVAL campaigns attached to a ContactList
 * whenever list membership changes.
 */
export async function rescreenCampaignsForList(contactListId: string): Promise<{ screened: number; failedCampaignIds: string[] }> {
  const campaigns = await prisma.campaign.findMany({
    where: {
      contactListId,
      status: { in: ["DRAFT", "PENDING_APPROVAL"] },
    },
    select: { id: true },
  });
  let screened = 0;
  const failedCampaignIds: string[] = [];
  for (const c of campaigns) {
    try {
      await screenCampaignRecipients(c.id);
      screened++;
    } catch (err) {
      failedCampaignIds.push(c.id);
      console.error(
        "[screening] rescreenCampaignsForList failed",
        JSON.stringify({ contactListId, campaignId: c.id, error: err instanceof Error ? err.message : String(err) })
      );
    }
  }
  if (failedCampaignIds.length > 0) {
    throw new AppError(
      "SCREENING_REFRESH_FAILED",
      `Failed to refresh recipient screening for ${failedCampaignIds.length} campaign(s). Please re-screen manually before approving.`,
      500,
      { contactListId, failedCampaignIds }
    );
  }
  return { screened, failedCampaignIds };
}

/**
 * Pre-send safety guard called immediately after atomic send claim and BEFORE SMTP.
 * Checks hard blocks and blocks (excluding current campaign), honoring ONLY valid non-stale
 * Founder/Founder Office overrides bound to the current evidence snapshot.
 */
/**
 * Transaction-aware pre-send screening check shared between the initial pre-send guard
 * and the locked final dispatch-start gate in `send-worker.ts`.
 * Enforces hard blocks, explicit EXCLUDE, BLOCK requiring non-stale OVERRIDE, and
 * default-excluded warnings requiring non-stale ACKNOWLEDGE or OVERRIDE.
 */
export async function checkPreSendScreeningWithClient(
  db: PrismaClient | Prisma.TransactionClient,
  params: {
    campaignId: string;
    campaignOwnerId: string | null;
    campaignPurpose: CampaignOutreachType;
    email: string;
  }
): Promise<{ allowed: true } | { allowed: false; reason: string; category: ScreeningCategory; severity: ScreeningSeverity }> {
  const evidenceMap = await loadScreeningEvidenceBatch(db, {
    emails: [params.email],
    currentCampaignId: params.campaignId,
    currentCampaignOwnerId: params.campaignOwnerId,
    currentPurpose: params.campaignPurpose,
  });
  const emailLower = params.email.toLowerCase();
  const evidence = evidenceMap.get(emailLower) ?? {
    activeSequences: [],
    hasSamePurposeContact: false,
    hasDiffPurposeContact: false,
  };
  const classification = classifyScreening(evidence, params.campaignPurpose);

  // Load the campaign's OWN stored screening decision for EVERY severity (not just BLOCK).
  // Respects explicit EXCLUDE decisions, default-excluded warnings (e.g. PREVIOUSLY_REPLIED),
  // stale decisions, and non-overridable hard blocks.
  const stored = await db.campaignRecipientScreening.findUnique({
    where: { campaignId_email: { campaignId: params.campaignId, email: params.email } },
    select: {
      decision: true,
      decidedEvidenceHash: true,
      decidedPurpose: true,
    },
  });

  if (classification.severity === "HARD_BLOCK") {
    return {
      allowed: false,
      reason: `Pre-send blocked: ${classification.reason}`,
      category: classification.category,
      severity: classification.severity,
    };
  }

  // Explicit EXCLUDE decision on this campaign ALWAYS blocks sending regardless of severity.
  if (stored?.decision === "EXCLUDE") {
    return {
      allowed: false,
      reason: "Pre-send blocked: recipient was explicitly excluded during screening.",
      category: classification.category,
      severity: classification.severity,
    };
  }

  const currentHash = hashString(canonicalEvidenceSnapshot(evidence, params.campaignPurpose));

  if (classification.severity === "BLOCK") {
    const validOverride =
      stored?.decision === "OVERRIDE" &&
      !isDecisionStale({
        decision: "OVERRIDE",
        decidedEvidenceHash: stored.decidedEvidenceHash,
        decidedPurpose: stored.decidedPurpose as CampaignOutreachType | null,
        currentEvidenceHash: currentHash,
        currentPurpose: params.campaignPurpose,
      });

    if (!validOverride) {
      return {
        allowed: false,
        reason: `Pre-send blocked (no valid override): ${classification.reason}`,
        category: classification.category,
        severity: classification.severity,
      };
    }
  }

  // Default-excluded warnings (e.g. PREVIOUSLY_REPLIED) require a valid, non-stale ACKNOWLEDGE or OVERRIDE.
  if (classification.severity === "WARN" && classification.defaultDecision === "EXCLUDE") {
    const validAckOrOverride =
      (stored?.decision === "ACKNOWLEDGE" || stored?.decision === "OVERRIDE") &&
      !isDecisionStale({
        decision: stored.decision,
        decidedEvidenceHash: stored.decidedEvidenceHash,
        decidedPurpose: stored.decidedPurpose as CampaignOutreachType | null,
        currentEvidenceHash: currentHash,
        currentPurpose: params.campaignPurpose,
      });

    if (!validAckOrOverride) {
      return {
        allowed: false,
        reason: `Pre-send blocked (warning requires acknowledgement): ${classification.reason}`,
        category: classification.category,
        severity: classification.severity,
      };
    }
  }

  return { allowed: true };
}

export async function checkPreSendScreening(params: {
  campaignId: string;
  campaignOwnerId: string | null;
  campaignPurpose: CampaignOutreachType;
  email: string;
}): Promise<{ allowed: true } | { allowed: false; reason: string; category: ScreeningCategory; severity: ScreeningSeverity }> {
  return checkPreSendScreeningWithClient(prisma, params);
}

/**
 * Marks stale screening rows across OTHER DRAFT/PENDING_APPROVAL campaigns when
 * a reply, meeting, or send event occurs for an email address.
 */
export async function invalidateScreeningForEmail(email: string, excludeCampaignId?: string): Promise<void> {
  const candidates = await prisma.campaignRecipientScreening.findMany({
    where: {
      email,
      decision: { in: ["ACKNOWLEDGE", "OVERRIDE"] },
      ...(excludeCampaignId ? { campaignId: { not: excludeCampaignId } } : {}),
      campaign: { status: { in: ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SENDING"] } },
    },
    select: { campaignId: true },
    distinct: ["campaignId"],
  });
  for (const c of candidates) {
    await screenCampaignRecipients(c.campaignId).catch(() => undefined);
  }
}

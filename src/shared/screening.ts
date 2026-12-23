// Pure Stage 1 recipient-screening policy, classification, evidence hashing, and staleness helpers.
// Keeps rules deterministic, explainable, and reusable across server, pre-send guards, and UI.
import type { CampaignOutreachType } from "./types.js";

export type ScreeningSeverity = "HARD_BLOCK" | "BLOCK" | "WARN" | "CLEAR";

export type ScreeningDecision = "INCLUDE" | "EXCLUDE" | "ACKNOWLEDGE" | "OVERRIDE";

export type MeetingStatus = "BOOKED" | "HELD" | "CANCELLED";

export type ScreeningCategory =
  | "UNSUBSCRIBED"
  | "SUPPRESSED"
  | "HARD_BOUNCE"
  | "INVALID_EMAIL"
  | "MEETING_BOOKED"
  | "ACTIVE_CONVERSATION"
  | "OTHER_ACTIVE_SEQUENCE"
  | "OWN_ACTIVE_SEQUENCE"
  | "PREVIOUSLY_REPLIED"
  | "MEETING_HELD"
  | "PREVIOUS_CONTACT_SAME_PURPOSE"
  | "PREVIOUS_CONTACT_DIFF_PURPOSE"
  | "MEETING_CANCELLED"
  | "NEVER_CONTACTED";

export const SCREENING_CATEGORY_LABELS: Record<ScreeningCategory, string> = {
  UNSUBSCRIBED: "Unsubscribed",
  SUPPRESSED: "Suppressed",
  HARD_BOUNCE: "Hard-bounced",
  INVALID_EMAIL: "Invalid / missing email",
  MEETING_BOOKED: "Meeting booked",
  ACTIVE_CONVERSATION: "Active conversation",
  OTHER_ACTIVE_SEQUENCE: "Active sequence (another employee)",
  OWN_ACTIVE_SEQUENCE: "Active sequence (your campaign)",
  PREVIOUSLY_REPLIED: "Previously replied",
  MEETING_HELD: "Meeting held",
  PREVIOUS_CONTACT_SAME_PURPOSE: "Previously contacted (same purpose)",
  PREVIOUS_CONTACT_DIFF_PURPOSE: "Previously contacted (different purpose)",
  MEETING_CANCELLED: "Previous meeting cancelled",
  NEVER_CONTACTED: "Never contacted",
};

/** Only genuinely active sequence states — manually paused, completed, and cancelled are excluded. */
export const GENUINELY_ACTIVE_SEQUENCE_STATES = new Set([
  "PENDING_INITIAL",
  "INITIAL_SENT",
  "FOLLOW_UP_SCHEDULED",
  "AWAITING_APPROVAL",
  "FOLLOW_UP_SENT",
]);

/** Only APPROVED / SENDING campaigns count as genuinely active sequences. */
export const GENUINELY_ACTIVE_CAMPAIGN_STATUSES = new Set(["APPROVED", "SENDING"]);

/** Conversation statuses that represent an active, unresolved conversation. */
export const ACTIVE_CONVERSATION_STATUSES = new Set([
  "NEEDS_REPLY",
  "WAITING_FOR_CONTACT",
  "MEETING_COORDINATION",
  "MEETING_SCHEDULED",
  "INTERESTED",
]);

export interface ScreeningEvidence {
  suppression?: { id: string; reason: string; createdAt: string } | null;
  invalidReason?: string | null;
  hardBounce?: { sendId: string; campaignId: string; campaignName: string; occurredAt: string } | null;
  latestMeeting?: {
    conversationId: string;
    campaignId: string;
    campaignName: string;
    status: MeetingStatus;
    meetingAt: string | null;
    meetingNotes: string | null;
  } | null;
  activeConversation?: {
    conversationId: string;
    campaignId: string;
    campaignName: string;
    status: string;
    ownerId: string | null;
    ownerName: string | null;
    lastMessageAt: string;
  } | null;
  activeSequences: Array<{
    stateId: string;
    campaignId: string;
    campaignName: string;
    campaignPurpose: CampaignOutreachType;
    campaignStatus: string;
    ownerId: string | null;
    ownerName: string | null;
    state: string;
    isOwnCampaign: boolean;
  }>;
  latestReply?: {
    sendId: string;
    campaignId: string;
    campaignName: string;
    campaignPurpose: CampaignOutreachType;
    ownerName: string | null;
    repliedAt: string;
  } | null;
  latestSend?: {
    sendId: string;
    campaignId: string;
    campaignName: string;
    campaignPurpose: CampaignOutreachType;
    ownerId: string | null;
    ownerName: string | null;
    fromEmail: string | null;
    sentAt: string;
    replied: boolean;
    bounced: boolean;
  } | null;
  hasSamePurposeContact: boolean;
  hasDiffPurposeContact: boolean;
}

export interface ScreeningClassification {
  severity: ScreeningSeverity;
  category: ScreeningCategory;
  reason: string;
  defaultDecision: ScreeningDecision;
}

/**
 * Classifies one recipient deterministically from organisation-wide evidence
 * (caller must exclude the current campaign's own records).
 */
export function classifyScreening(
  evidence: ScreeningEvidence,
  _currentPurpose: CampaignOutreachType
): ScreeningClassification {
  // 1. HARD BLOCKS — never overridable
  if (evidence.suppression) {
    if (evidence.suppression.reason === "UNSUBSCRIBE") {
      return {
        severity: "HARD_BLOCK",
        category: "UNSUBSCRIBED",
        reason: "Recipient unsubscribed from FocusRealm outreach.",
        defaultDecision: "EXCLUDE",
      };
    }
    if (evidence.suppression.reason === "HARD_BOUNCE") {
      return {
        severity: "HARD_BLOCK",
        category: "HARD_BOUNCE",
        reason: "Previous hard bounce recorded for this email address.",
        defaultDecision: "EXCLUDE",
      };
    }
    if (evidence.suppression.reason === "INVALID_EMAIL") {
      return {
        severity: "HARD_BLOCK",
        category: "INVALID_EMAIL",
        reason: "Email address is invalid / non-sendable.",
        defaultDecision: "EXCLUDE",
      };
    }
    return {
      severity: "HARD_BLOCK",
      category: "SUPPRESSED",
      reason: `Suppressed (${evidence.suppression.reason.replace(/_/g, " ").toLowerCase()}).`,
      defaultDecision: "EXCLUDE",
    };
  }

  if (evidence.hardBounce) {
    return {
      severity: "HARD_BLOCK",
      category: "HARD_BOUNCE",
      reason: `Hard-bounced in "${evidence.hardBounce.campaignName}".`,
      defaultDecision: "EXCLUDE",
    };
  }

  // Invalid email is non-sendable and kept distinct from unsubscribe/suppression
  if (evidence.invalidReason) {
    return {
      severity: "HARD_BLOCK",
      category: "INVALID_EMAIL",
      reason: `Invalid email: ${evidence.invalidReason}`,
      defaultDecision: "EXCLUDE",
    };
  }

  // 2. BLOCKS — FOUNDER / FOUNDER_OFFICE override with mandatory written reason
  if (evidence.latestMeeting?.status === "BOOKED") {
    const when = evidence.latestMeeting.meetingAt
      ? ` (${evidence.latestMeeting.meetingAt.slice(0, 10)})`
      : "";
    return {
      severity: "BLOCK",
      category: "MEETING_BOOKED",
      reason: `Meeting already booked${when} in "${evidence.latestMeeting.campaignName}".`,
      defaultDecision: "EXCLUDE",
    };
  }

  if (evidence.activeConversation) {
    return {
      severity: "BLOCK",
      category: "ACTIVE_CONVERSATION",
      reason: `Active conversation (${evidence.activeConversation.status.replace(/_/g, " ").toLowerCase()}) in "${evidence.activeConversation.campaignName}".`,
      defaultDecision: "EXCLUDE",
    };
  }

  const otherActive = evidence.activeSequences.find((s) => !s.isOwnCampaign);
  if (otherActive) {
    return {
      severity: "BLOCK",
      category: "OTHER_ACTIVE_SEQUENCE",
      reason: `Active sequence owned by ${otherActive.ownerName || "another employee"} in "${otherActive.campaignName}".`,
      defaultDecision: "EXCLUDE",
    };
  }

  // 3. WARNINGS — employee may acknowledge
  const ownActive = evidence.activeSequences.find((s) => s.isOwnCampaign);
  if (ownActive) {
    return {
      severity: "WARN",
      category: "OWN_ACTIVE_SEQUENCE",
      reason: `Active sequence in your other campaign "${ownActive.campaignName}".`,
      defaultDecision: "EXCLUDE",
    };
  }

  if (evidence.latestReply) {
    return {
      severity: "WARN",
      category: "PREVIOUSLY_REPLIED",
      reason: `Previously replied in "${evidence.latestReply.campaignName}" (no active conversation).`,
      defaultDecision: "EXCLUDE",
    };
  }

  if (evidence.latestMeeting?.status === "HELD") {
    return {
      severity: "WARN",
      category: "MEETING_HELD",
      reason: `Previous meeting held in "${evidence.latestMeeting.campaignName}".`,
      defaultDecision: "INCLUDE",
    };
  }

  if (evidence.hasSamePurposeContact && evidence.latestSend) {
    return {
      severity: "WARN",
      category: "PREVIOUS_CONTACT_SAME_PURPOSE",
      reason: `Previously contacted for the same purpose in "${evidence.latestSend.campaignName}".`,
      defaultDecision: "INCLUDE",
    };
  }

  if (evidence.hasDiffPurposeContact && evidence.latestSend) {
    return {
      severity: "WARN",
      category: "PREVIOUS_CONTACT_DIFF_PURPOSE",
      reason: `Previously contacted for a different purpose in "${evidence.latestSend.campaignName}".`,
      defaultDecision: "INCLUDE",
    };
  }

  // 4. CLEAR — no restriction
  if (evidence.latestMeeting?.status === "CANCELLED") {
    return {
      severity: "CLEAR",
      category: "MEETING_CANCELLED",
      reason: `Previous meeting cancelled in "${evidence.latestMeeting.campaignName}" (no restriction).`,
      defaultDecision: "INCLUDE",
    };
  }

  return {
    severity: "CLEAR",
    category: "NEVER_CONTACTED",
    reason: "Never contacted before.",
    defaultDecision: "INCLUDE",
  };
}

/** Canonical JSON snapshot of decision-driving evidence only (excludes unrelated profile edits). */
export function canonicalEvidenceSnapshot(
  evidence: ScreeningEvidence,
  campaignPurpose: CampaignOutreachType
): string {
  return JSON.stringify({
    campaignPurpose,
    suppression: evidence.suppression
      ? { id: evidence.suppression.id, reason: evidence.suppression.reason }
      : null,
    invalidReason: evidence.invalidReason ?? null,
    hardBounce: evidence.hardBounce
      ? { sendId: evidence.hardBounce.sendId, occurredAt: evidence.hardBounce.occurredAt }
      : null,
    latestMeeting: evidence.latestMeeting
      ? {
          conversationId: evidence.latestMeeting.conversationId,
          status: evidence.latestMeeting.status,
          meetingAt: evidence.latestMeeting.meetingAt,
        }
      : null,
    activeConversation: evidence.activeConversation
      ? {
          conversationId: evidence.activeConversation.conversationId,
          status: evidence.activeConversation.status,
          lastMessageAt: evidence.activeConversation.lastMessageAt,
        }
      : null,
    activeSequences: [...evidence.activeSequences]
      .sort((a, b) => a.stateId.localeCompare(b.stateId))
      .map((s) => ({ stateId: s.stateId, state: s.state, isOwnCampaign: s.isOwnCampaign })),
    latestReply: evidence.latestReply
      ? { sendId: evidence.latestReply.sendId, repliedAt: evidence.latestReply.repliedAt }
      : null,
    latestSend: evidence.latestSend
      ? {
          sendId: evidence.latestSend.sendId,
          sentAt: evidence.latestSend.sentAt,
          replied: evidence.latestSend.replied,
          bounced: evidence.latestSend.bounced,
        }
      : null,
    hasSamePurposeContact: evidence.hasSamePurposeContact,
    hasDiffPurposeContact: evidence.hasDiffPurposeContact,
  });
}

export function isDecisionStale(params: {
  decision: ScreeningDecision | null | undefined;
  decidedEvidenceHash: string | null | undefined;
  decidedPurpose: CampaignOutreachType | null | undefined;
  currentEvidenceHash: string;
  currentPurpose: CampaignOutreachType;
}): boolean {
  if (!params.decision || (params.decision !== "ACKNOWLEDGE" && params.decision !== "OVERRIDE")) {
    return false;
  }
  if (!params.decidedEvidenceHash || !params.decidedPurpose) return true;
  return (
    params.decidedEvidenceHash !== params.currentEvidenceHash ||
    params.decidedPurpose !== params.currentPurpose
  );
}

/**
 * Resolves effective legacy + explicit meeting status on a Conversation.
 * Cancelled stays CANCELLED; held stays HELD; legacy MEETING_SCHEDULED or meetingAt implies BOOKED.
 */
export function effectiveMeetingStatus(conv: {
  status: string;
  meetingAt: Date | string | null;
  meetingStatus?: MeetingStatus | null;
}): MeetingStatus | null {
  if (conv.meetingStatus) return conv.meetingStatus;
  if (conv.status === "MEETING_SCHEDULED" || conv.meetingAt) return "BOOKED";
  return null;
}

export function canRoleOverrideScreeningBlock(role: string | undefined): boolean {
  return role === "FOUNDER" || role === "FOUNDER_OFFICE";
}

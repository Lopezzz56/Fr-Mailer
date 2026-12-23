import { describe, expect, it } from "vitest";
import {
  canRoleOverrideScreeningBlock,
  canonicalEvidenceSnapshot,
  classifyScreening,
  effectiveMeetingStatus,
  isDecisionStale,
  type ScreeningEvidence,
} from "./screening.js";

const emptyEvidence = (): ScreeningEvidence => ({
  activeSequences: [],
  hasSamePurposeContact: false,
  hasDiffPurposeContact: false,
});

describe("Stage 1 screening policy", () => {
  it("marks unsubscribed, suppressed, and hard-bounced as non-overridable HARD_BLOCK", () => {
    const unsub = classifyScreening(
      { ...emptyEvidence(), suppression: { id: "s1", reason: "UNSUBSCRIBE", createdAt: "2026-12-01T00:00:00Z" } },
      "CUSTOMER_OUTREACH"
    );
    expect(unsub.severity).toBe("HARD_BLOCK");
    expect(unsub.category).toBe("UNSUBSCRIBED");

    const supp = classifyScreening(
      { ...emptyEvidence(), suppression: { id: "s2", reason: "MANUAL", createdAt: "2026-12-01T00:00:00Z" } },
      "CUSTOMER_OUTREACH"
    );
    expect(supp.severity).toBe("HARD_BLOCK");
    expect(supp.category).toBe("SUPPRESSED");

    const bounce = classifyScreening(
      { ...emptyEvidence(), hardBounce: { sendId: "sd1", campaignId: "c1", campaignName: "Old", occurredAt: "2026-12-01T00:00:00Z" } },
      "CUSTOMER_OUTREACH"
    );
    expect(bounce.severity).toBe("HARD_BLOCK");
    expect(bounce.category).toBe("HARD_BOUNCE");
  });

  it("keeps invalid emails distinct from unsubscribe/suppression", () => {
    const inv = classifyScreening({ ...emptyEvidence(), invalidReason: "No MX record" }, "CUSTOMER_OUTREACH");
    expect(inv.category).toBe("INVALID_EMAIL");
    expect(inv.severity).toBe("HARD_BLOCK");
    expect(inv.reason).toContain("No MX record");
  });

  it("applies meeting statuses: BOOKED=BLOCK, HELD=WARN, CANCELLED=CLEAR", () => {
    const baseMeeting = { conversationId: "cv1", campaignId: "c1", campaignName: "Demo", meetingAt: "2026-12-25T10:00:00Z", meetingNotes: null };
    expect(classifyScreening({ ...emptyEvidence(), latestMeeting: { ...baseMeeting, status: "BOOKED" } }, "CUSTOMER_OUTREACH").severity).toBe("BLOCK");
    expect(classifyScreening({ ...emptyEvidence(), latestMeeting: { ...baseMeeting, status: "HELD" } }, "CUSTOMER_OUTREACH").severity).toBe("WARN");
    expect(classifyScreening({ ...emptyEvidence(), latestMeeting: { ...baseMeeting, status: "CANCELLED" } }, "CUSTOMER_OUTREACH").severity).toBe("CLEAR");
  });

  it("treats active conversation and another employee's active sequence as BLOCK, own active sequence as WARN", () => {
    const activeConv = classifyScreening(
      {
        ...emptyEvidence(),
        activeConversation: {
          conversationId: "cv1",
          campaignId: "c1",
          campaignName: "Other",
          status: "NEEDS_REPLY",
          ownerId: "u2",
          ownerName: "Bob",
          lastMessageAt: "2026-12-20T00:00:00Z",
        },
      },
      "CUSTOMER_OUTREACH"
    );
    expect(activeConv.severity).toBe("BLOCK");
    expect(activeConv.category).toBe("ACTIVE_CONVERSATION");

    const otherSeq = classifyScreening(
      {
        ...emptyEvidence(),
        activeSequences: [
          {
            stateId: "st1",
            campaignId: "c2",
            campaignName: "Team A",
            campaignPurpose: "CUSTOMER_OUTREACH",
            campaignStatus: "SENDING",
            ownerId: "u2",
            ownerName: "Bob",
            state: "FOLLOW_UP_SCHEDULED",
            isOwnCampaign: false,
          },
        ],
      },
      "CUSTOMER_OUTREACH"
    );
    expect(otherSeq.severity).toBe("BLOCK");
    expect(otherSeq.category).toBe("OTHER_ACTIVE_SEQUENCE");

    const ownSeq = classifyScreening(
      {
        ...emptyEvidence(),
        activeSequences: [
          {
            stateId: "st2",
            campaignId: "c3",
            campaignName: "My Other",
            campaignPurpose: "PARTNERSHIPS",
            campaignStatus: "SENDING",
            ownerId: "u1",
            ownerName: "Alice",
            state: "FOLLOW_UP_SCHEDULED",
            isOwnCampaign: true,
          },
        ],
      },
      "CUSTOMER_OUTREACH"
    );
    expect(ownSeq.severity).toBe("WARN");
    expect(ownSeq.category).toBe("OWN_ACTIVE_SEQUENCE");
  });

  it("warns and excludes by default for previous reply without active conversation", () => {
    const rep = classifyScreening(
      {
        ...emptyEvidence(),
        latestReply: {
          sendId: "sd1",
          campaignId: "c1",
          campaignName: "Past",
          campaignPurpose: "CUSTOMER_OUTREACH",
          ownerName: "Bob",
          repliedAt: "2026-11-10T00:00:00Z",
        },
      },
      "CUSTOMER_OUTREACH"
    );
    expect(rep.severity).toBe("WARN");
    expect(rep.category).toBe("PREVIOUSLY_REPLIED");
    expect(rep.defaultDecision).toBe("EXCLUDE");
  });

  it("marks decisions stale when evidence hash or campaign purpose changes, valid otherwise", () => {
    expect(
      isDecisionStale({
        decision: "ACKNOWLEDGE",
        decidedEvidenceHash: "h1",
        decidedPurpose: "CUSTOMER_OUTREACH",
        currentEvidenceHash: "h1",
        currentPurpose: "CUSTOMER_OUTREACH",
      })
    ).toBe(false);

    expect(
      isDecisionStale({
        decision: "ACKNOWLEDGE",
        decidedEvidenceHash: "h1",
        decidedPurpose: "CUSTOMER_OUTREACH",
        currentEvidenceHash: "h2",
        currentPurpose: "CUSTOMER_OUTREACH",
      })
    ).toBe(true);

    expect(
      isDecisionStale({
        decision: "OVERRIDE",
        decidedEvidenceHash: "h1",
        decidedPurpose: "CUSTOMER_OUTREACH",
        currentEvidenceHash: "h1",
        currentPurpose: "PARTNERSHIPS",
      })
    ).toBe(true);
  });

  it("keeps canonical evidence snapshot deterministic across sequence ordering", () => {
    const s1 = { stateId: "a", campaignId: "c1", campaignName: "A", campaignPurpose: "CUSTOMER_OUTREACH" as const, campaignStatus: "SENDING", ownerId: "u1", ownerName: "A", state: "FOLLOW_UP_SCHEDULED", isOwnCampaign: true };
    const s2 = { stateId: "b", campaignId: "c2", campaignName: "B", campaignPurpose: "CUSTOMER_OUTREACH" as const, campaignStatus: "SENDING", ownerId: "u2", ownerName: "B", state: "FOLLOW_UP_SCHEDULED", isOwnCampaign: false };
    expect(canonicalEvidenceSnapshot({ ...emptyEvidence(), activeSequences: [s1, s2] }, "CUSTOMER_OUTREACH"))
      .toBe(canonicalEvidenceSnapshot({ ...emptyEvidence(), activeSequences: [s2, s1] }, "CUSTOMER_OUTREACH"));
  });

  it("resolves legacy meeting statuses and override permissions accurately", () => {
    expect(effectiveMeetingStatus({ status: "MEETING_SCHEDULED", meetingAt: null })).toBe("BOOKED");
    expect(effectiveMeetingStatus({ status: "INTERESTED", meetingAt: "2026-12-25T10:00:00Z" })).toBe("BOOKED");
    expect(effectiveMeetingStatus({ status: "INTERESTED", meetingAt: "2026-12-25T10:00:00Z", meetingStatus: "CANCELLED" })).toBe("CANCELLED");
    expect(effectiveMeetingStatus({ status: "INTERESTED", meetingAt: null })).toBeNull();

    expect(canRoleOverrideScreeningBlock("FOUNDER")).toBe(true);
    expect(canRoleOverrideScreeningBlock("FOUNDER_OFFICE")).toBe(true);
    expect(canRoleOverrideScreeningBlock("EMPLOYEE")).toBe(false);
  });

  it("keeps ACTIVE_CONVERSATION as BLOCK even when meetingStatus is CANCELLED", () => {
    const res = classifyScreening(
      {
        ...emptyEvidence(),
        latestMeeting: {
          conversationId: "cv1",
          campaignId: "c1",
          campaignName: "Demo",
          status: "CANCELLED",
          meetingAt: "2026-12-25T10:00:00Z",
          meetingNotes: "Cancelled call",
        },
        activeConversation: {
          conversationId: "cv1",
          campaignId: "c1",
          campaignName: "Demo",
          status: "NEEDS_REPLY",
          ownerId: "u2",
          ownerName: "Bob",
          lastMessageAt: "2026-12-20T00:00:00Z",
        },
      },
      "CUSTOMER_OUTREACH"
    );
    expect(res.severity).toBe("BLOCK");
    expect(res.category).toBe("ACTIVE_CONVERSATION");
  });
});

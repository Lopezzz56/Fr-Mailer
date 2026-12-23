import { describe, it, expect, vi, beforeEach } from "vitest";
import prisma from "../db.js";
import { checkPreSendScreening, hashString } from "./recipient-screening.js";
import { canonicalEvidenceSnapshot, type ScreeningEvidence } from "../../shared/screening.js";

describe("P0 #2 — Pre-send screening enforces ALL stored decisions & default-excluded warnings", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  function mockBaseEvidence(opts: {
    suppression?: ScreeningEvidence["suppression"];
    latestReply?: ScreeningEvidence["latestReply"];
    activeConversation?: ScreeningEvidence["activeConversation"];
  }) {
    vi.spyOn(prisma.suppressionEntry, "findMany").mockResolvedValue(
      opts.suppression
        ? [{ id: opts.suppression.id, email: "lead@hotel.com", reason: opts.suppression.reason, createdAt: new Date(opts.suppression.createdAt) } as any]
        : []
    );
    vi.spyOn(prisma.send, "findMany").mockResolvedValue(
      opts.latestReply
        ? ([
            {
              id: opts.latestReply.sendId,
              email: "lead@hotel.com",
              campaignId: opts.latestReply.campaignId,
              fromEmailSnapshot: "sender@focusrealm.org",
              sentAt: new Date("2026-12-01T10:00:00Z"),
              bouncedAt: null,
              repliedAt: new Date(opts.latestReply.repliedAt),
              createdAt: new Date("2026-12-01T10:00:00Z"),
              campaign: {
                id: opts.latestReply.campaignId,
                name: opts.latestReply.campaignName,
                outreachType: opts.latestReply.campaignPurpose,
                createdById: "u-other",
                createdBy: { name: "Teammate" },
              },
            },
          ] as any)
        : []
    );
    vi.spyOn(prisma.conversation, "findMany").mockResolvedValue(
      opts.activeConversation
        ? ([
            {
              id: opts.activeConversation.conversationId,
              recipientEmail: "lead@hotel.com",
              campaignId: opts.activeConversation.campaignId,
              status: opts.activeConversation.status,
              ownerId: opts.activeConversation.ownerId,
              meetingAt: null,
              meetingStatus: null,
              meetingNotes: null,
              lastMessageAt: new Date(opts.activeConversation.lastMessageAt),
              owner: { name: "Teammate" },
              campaign: { name: opts.activeConversation.campaignName },
            },
          ] as any)
        : []
    );
    vi.spyOn(prisma.campaignRecipientState, "findMany").mockResolvedValue([]);
  }

  it("blocks a CLEAR recipient explicitly marked EXCLUDE on this campaign", async () => {
    mockBaseEvidence({});
    vi.spyOn(prisma.campaignRecipientScreening, "findUnique").mockResolvedValue({
      decision: "EXCLUDE",
      decidedEvidenceHash: null,
      decidedPurpose: "CUSTOMER_OUTREACH",
    } as any);

    const res = await checkPreSendScreening({
      campaignId: "camp-1",
      campaignOwnerId: "u-1",
      campaignPurpose: "CUSTOMER_OUTREACH",
      email: "lead@hotel.com",
    });
    expect(res.allowed).toBe(false);
    if (!res.allowed) expect(res.reason).toMatch(/explicitly excluded/i);
  });

  it("blocks default-excluded PREVIOUSLY_REPLIED warning when unacknowledged", async () => {
    mockBaseEvidence({
      latestReply: {
        sendId: "s-prev",
        campaignId: "camp-other",
        campaignName: "Other Campaign",
        campaignPurpose: "CUSTOMER_OUTREACH",
        ownerName: "Teammate",
        repliedAt: "2026-12-02T10:00:00.000Z",
      },
    });
    vi.spyOn(prisma.campaignRecipientScreening, "findUnique").mockResolvedValue({
      decision: null,
      decidedEvidenceHash: null,
      decidedPurpose: null,
    } as any);

    const res = await checkPreSendScreening({
      campaignId: "camp-1",
      campaignOwnerId: "u-1",
      campaignPurpose: "CUSTOMER_OUTREACH",
      email: "lead@hotel.com",
    });
    expect(res.allowed).toBe(false);
    if (!res.allowed) expect(res.reason).toMatch(/requires acknowledgement/i);
  });

  it("blocks default-excluded PREVIOUSLY_REPLIED when acknowledgement is stale", async () => {
    mockBaseEvidence({
      latestReply: {
        sendId: "s-prev",
        campaignId: "camp-other",
        campaignName: "Other Campaign",
        campaignPurpose: "CUSTOMER_OUTREACH",
        ownerName: "Teammate",
        repliedAt: "2026-12-02T10:00:00.000Z",
      },
    });
    vi.spyOn(prisma.campaignRecipientScreening, "findUnique").mockResolvedValue({
      decision: "ACKNOWLEDGE",
      decidedEvidenceHash: "stale-hash-from-before-reply",
      decidedPurpose: "CUSTOMER_OUTREACH",
    } as any);

    const res = await checkPreSendScreening({
      campaignId: "camp-1",
      campaignOwnerId: "u-1",
      campaignPurpose: "CUSTOMER_OUTREACH",
      email: "lead@hotel.com",
    });
    expect(res.allowed).toBe(false);
    if (!res.allowed) expect(res.reason).toMatch(/requires acknowledgement/i);
  });

  it("allows default-excluded PREVIOUSLY_REPLIED when a fresh ACKNOWLEDGE matches current evidence hash", async () => {
    const latestReply = {
      sendId: "s-prev",
      campaignId: "camp-other",
      campaignName: "Other Campaign",
      campaignPurpose: "CUSTOMER_OUTREACH" as const,
      ownerName: "Teammate",
      repliedAt: "2026-12-02T10:00:00.000Z",
    };
    mockBaseEvidence({ latestReply });

    const expectedEvidence: ScreeningEvidence = {
      activeSequences: [],
      hasSamePurposeContact: true,
      hasDiffPurposeContact: false,
      latestSend: {
        sendId: "s-prev",
        campaignId: "camp-other",
        campaignName: "Other Campaign",
        campaignPurpose: "CUSTOMER_OUTREACH",
        ownerId: "u-other",
        ownerName: "Teammate",
        fromEmail: "sender@focusrealm.org",
        sentAt: "2026-12-01T10:00:00.000Z",
        replied: true,
        bounced: false,
      },
      latestReply,
    };
    const currentHash = hashString(canonicalEvidenceSnapshot(expectedEvidence, "CUSTOMER_OUTREACH"));

    vi.spyOn(prisma.campaignRecipientScreening, "findUnique").mockResolvedValue({
      decision: "ACKNOWLEDGE",
      decidedEvidenceHash: currentHash,
      decidedPurpose: "CUSTOMER_OUTREACH",
    } as any);

    const res = await checkPreSendScreening({
      campaignId: "camp-1",
      campaignOwnerId: "u-1",
      campaignPurpose: "CUSTOMER_OUTREACH",
      email: "lead@hotel.com",
    });
    expect(res.allowed).toBe(true);
  });

  it("keeps HARD_BLOCK non-overridable even when a stored OVERRIDE exists", async () => {
    mockBaseEvidence({
      suppression: { id: "sup-1", reason: "UNSUBSCRIBED", createdAt: "2026-12-01T00:00:00.000Z" },
    });
    vi.spyOn(prisma.campaignRecipientScreening, "findUnique").mockResolvedValue({
      decision: "OVERRIDE",
      decidedEvidenceHash: "anything",
      decidedPurpose: "CUSTOMER_OUTREACH",
    } as any);

    const res = await checkPreSendScreening({
      campaignId: "camp-1",
      campaignOwnerId: "u-1",
      campaignPurpose: "CUSTOMER_OUTREACH",
      email: "lead@hotel.com",
    });
    expect(res.allowed).toBe(false);
    if (!res.allowed) expect(res.severity).toBe("HARD_BLOCK");
  });
});

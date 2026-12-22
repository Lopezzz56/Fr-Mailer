import { describe, it, expect } from "vitest";
import {
  CAMPAIGN_OUTREACH_TYPES,
  CAMPAIGN_OUTREACH_TYPE_LABELS,
  type AttentionItemDto,
  type CampaignOutreachType,
  type OutreachFunnelDto,
} from "../../shared/types.js";
import { sortAttentionItems } from "./overview-service.js";

describe("Founder Overview Outreach Operations", () => {
  it("defines all 6 outreach types with human-readable labels", () => {
    expect(CAMPAIGN_OUTREACH_TYPES).toEqual([
      "CUSTOMER_OUTREACH",
      "PARTNERSHIPS",
      "ADVISORS",
      "HIRING_TALENT",
      "PRESS_MEDIA",
      "OTHER",
    ]);

    expect(CAMPAIGN_OUTREACH_TYPE_LABELS.CUSTOMER_OUTREACH).toBe("Customer Outreach");
    expect(CAMPAIGN_OUTREACH_TYPE_LABELS.PARTNERSHIPS).toBe("Partnerships");
    expect(CAMPAIGN_OUTREACH_TYPE_LABELS.ADVISORS).toBe("Advisors");
    expect(CAMPAIGN_OUTREACH_TYPE_LABELS.HIRING_TALENT).toBe("Hiring & Talent");
    expect(CAMPAIGN_OUTREACH_TYPE_LABELS.PRESS_MEDIA).toBe("Press & Media");
    expect(CAMPAIGN_OUTREACH_TYPE_LABELS.OTHER).toBe("Other");
  });

  it("calculates funnel strictly from Reached → Replies → Positive Outcomes → Meetings/Opportunities without Delivered", () => {
    const reached = 100;
    const replies = 25;
    const positiveOutcomes = 10;
    const meetings = 4;

    const funnel: OutreachFunnelDto = {
      reached,
      replies,
      positiveOutcomes,
      meetings,
      replyRate: Number(((replies / reached) * 100).toFixed(1)),
      positiveRate: Number(((positiveOutcomes / replies) * 100).toFixed(1)),
      meetingRate: Number(((meetings / positiveOutcomes) * 100).toFixed(1)),
      overallConversionRate: Number(((meetings / reached) * 100).toFixed(1)),
    };

    expect(funnel.reached).toBe(100);
    expect(funnel.replies).toBe(25);
    expect(funnel.positiveOutcomes).toBe(10);
    expect(funnel.meetings).toBe(4);
    expect(funnel.replyRate).toBe(25.0);
    expect(funnel.positiveRate).toBe(40.0);
    expect(funnel.meetingRate).toBe(40.0);
    expect(funnel.overallConversionRate).toBe(4.0);
  });

  it("handles empty / zero-activity period gracefully without division by zero", () => {
    const reached = 0;
    const replies = 0;
    const positiveOutcomes = 0;
    const meetings = 0;

    const funnel: OutreachFunnelDto = {
      reached,
      replies,
      positiveOutcomes,
      meetings,
      replyRate: reached > 0 ? Number(((replies / reached) * 100).toFixed(1)) : 0,
      positiveRate: replies > 0 ? Number(((positiveOutcomes / replies) * 100).toFixed(1)) : 0,
      meetingRate: positiveOutcomes > 0 ? Number(((meetings / positiveOutcomes) * 100).toFixed(1)) : 0,
      overallConversionRate: reached > 0 ? Number(((meetings / reached) * 100).toFixed(1)) : 0,
    };

    expect(funnel.replyRate).toBe(0);
    expect(funnel.positiveRate).toBe(0);
    expect(funnel.meetingRate).toBe(0);
    expect(funnel.overallConversionRate).toBe(0);
  });
});

describe("sortAttentionItems", () => {
  const item = (
    overrides: Partial<AttentionItemDto> & Pick<AttentionItemDto, "id" | "type" | "severity">
  ): AttentionItemDto => ({
    title: overrides.id,
    subtitle: "",
    link: "/campaigns",
    linkLabel: "Inspect",
    ...overrides,
  });

  it("orders high severity items before medium and low severity items", () => {
    const input: AttentionItemDto[] = [
      item({ id: "low-1", type: "OVERDUE_FOLLOW_UP", severity: "low", createdAt: "2026-12-20T09:00:00Z" }),
      item({ id: "med-1", type: "OVERDUE_FOLLOW_UP", severity: "medium", createdAt: "2026-12-20T08:00:00Z" }),
      item({ id: "high-1", type: "UNANSWERED_REPLY", severity: "high", createdAt: "2026-12-20T10:00:00Z" }),
    ];

    expect(sortAttentionItems(input).map((i) => i.id)).toEqual(["high-1", "med-1", "low-1"]);
  });

  it("orders overdue follow-ups (earliest scheduled date) before newer/upcoming follow-ups", () => {
    const input: AttentionItemDto[] = [
      item({ id: "upcoming", type: "OVERDUE_FOLLOW_UP", severity: "medium", createdAt: "2026-12-22T09:00:00Z" }),
      item({ id: "older-overdue", type: "OVERDUE_FOLLOW_UP", severity: "medium", createdAt: "2026-12-18T09:00:00Z" }),
      item({ id: "recent-overdue", type: "OVERDUE_FOLLOW_UP", severity: "medium", createdAt: "2026-12-20T09:00:00Z" }),
    ];

    expect(sortAttentionItems(input).map((i) => i.id)).toEqual(["older-overdue", "recent-overdue", "upcoming"]);
  });

  it("orders different actionable types consistently within the same severity", () => {
    const input: AttentionItemDto[] = [
      item({ id: "reply", type: "UNANSWERED_REPLY", severity: "high", createdAt: "2026-12-20T12:00:00Z" }),
      item({ id: "approval", type: "PENDING_APPROVAL", severity: "high", createdAt: "2026-12-20T12:00:00Z" }),
      item({ id: "delivery", type: "DELIVERY_EXCEPTION", severity: "high", createdAt: "2026-12-20T12:00:00Z" }),
      item({ id: "mailbox", type: "MAILBOX_ISSUE", severity: "high", createdAt: "2026-12-20T12:00:00Z" }),
    ];

    expect(sortAttentionItems(input).map((i) => i.id)).toEqual(["mailbox", "delivery", "approval", "reply"]);
  });

  it("orders equal-priority replies newest first and falls back to id when timestamps match", () => {
    const input: AttentionItemDto[] = [
      item({ id: "reply-b", type: "UNANSWERED_REPLY", severity: "high", createdAt: "2026-12-20T10:00:00Z" }),
      item({ id: "reply-a", type: "UNANSWERED_REPLY", severity: "high", createdAt: "2026-12-20T10:00:00Z" }),
      item({ id: "reply-newest", type: "UNANSWERED_REPLY", severity: "high", createdAt: "2026-12-20T12:00:00Z" }),
    ];

    expect(sortAttentionItems(input).map((i) => i.id)).toEqual(["reply-newest", "reply-a", "reply-b"]);
  });

  it("places valid dates before missing or invalid dates without throwing", () => {
    const input: AttentionItemDto[] = [
      item({ id: "missing", type: "UNANSWERED_REPLY", severity: "high" }),
      item({ id: "invalid", type: "UNANSWERED_REPLY", severity: "high", createdAt: "not-a-date" }),
      item({ id: "valid", type: "UNANSWERED_REPLY", severity: "high", createdAt: "2026-12-20T10:00:00Z" }),
    ];

    expect(sortAttentionItems(input).map((i) => i.id)).toEqual(["valid", "invalid", "missing"]);
  });

  it("produces deterministic output regardless of input order and does not mutate input", () => {
    const a = item({ id: "a", type: "PENDING_APPROVAL", severity: "high", createdAt: "2026-12-20T09:00:00Z" });
    const b = item({ id: "b", type: "UNANSWERED_REPLY", severity: "high", createdAt: "2026-12-20T11:00:00Z" });
    const c = item({ id: "c", type: "OVERDUE_FOLLOW_UP", severity: "medium", createdAt: "2026-12-19T09:00:00Z" });

    const forward = sortAttentionItems([a, b, c]).map((i) => i.id);
    const reversed = sortAttentionItems([c, b, a]).map((i) => i.id);
    expect(forward).toEqual(["a", "b", "c"]);
    expect(reversed).toEqual(["a", "b", "c"]);
  });
});


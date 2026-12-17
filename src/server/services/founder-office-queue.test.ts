import { describe, it, expect } from "vitest";
import {
  buildDayBuckets,
  buildFounderOfficeFunnel,
  groupSendExceptions,
  normalizeExceptionSummary,
} from "./founder-office-queue-service.js";
import { FounderOfficeQueueFilterQuerySchema } from "../../shared/types.js";
import { hasPermission } from "../../shared/auth.js";

describe("Founder Office Queue", () => {
  it("computes operational funnel rates cleanly without division by zero", () => {
    const funnel = buildFounderOfficeFunnel({
      assigned: 200,
      uniqueReached: 150,
      uniqueReplies: 30,
      positiveOutcomes: 9,
    });
    expect(funnel).toEqual({
      assigned: 200,
      uniqueReached: 150,
      uniqueReplies: 30,
      positiveOutcomes: 9,
      reachedRate: 75.0,
      replyRate: 20.0,
      positiveRate: 30.0,
    });

    const empty = buildFounderOfficeFunnel({
      assigned: 0,
      uniqueReached: 0,
      uniqueReplies: 0,
      positiveOutcomes: 0,
    });
    expect(empty.reachedRate).toBe(0);
    expect(empty.replyRate).toBe(0);
    expect(empty.positiveRate).toBe(0);
  });

  it("groups related send failures and strips per-recipient emails so the queue is not flooded", () => {
    const t1 = new Date("2026-12-15T08:00:00.000Z");
    const t2 = new Date("2026-12-15T09:30:00.000Z");
    const t3 = new Date("2026-12-15T07:00:00.000Z");

    const grouped = groupSendExceptions([
      {
        campaignId: "camp-1",
        campaignName: "Hotel Outreach",
        ownerName: "Sehej",
        status: "FAILED",
        lastError: "550 5.1.1 <alice@hotel.com> User unknown",
        updatedAt: t1,
      },
      {
        campaignId: "camp-1",
        campaignName: "Hotel Outreach",
        ownerName: "Sehej",
        status: "FAILED",
        lastError: "550 5.1.1 <bob@resort.com> User unknown",
        updatedAt: t2,
      },
      {
        campaignId: "camp-1",
        campaignName: "Hotel Outreach",
        ownerName: "Sehej",
        status: "UNKNOWN",
        lastError: null,
        updatedAt: t3,
      },
    ]);

    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({
      kind: "SEND_FAILURE",
      campaignId: "camp-1",
      count: 2,
      summary: "550 5.1.1 <<recipient>> User unknown",
      latestAt: t2.toISOString(),
    });
    expect(grouped[1]).toMatchObject({
      kind: "UNKNOWN_SEND",
      campaignId: "camp-1",
      count: 1,
    });
    expect(normalizeExceptionSummary("FAILED", "queued as 4jpMJS5rNgz8sWP")).toBe("queued");
  });

  it("builds 7-day and 30-day UTC day buckets ending on the reference date", () => {
    const ref = new Date("2026-12-15T10:00:00.000Z");
    const seven = buildDayBuckets(7, ref);
    const thirty = buildDayBuckets(30, ref);

    expect(seven).toHaveLength(7);
    expect(seven[0]?.dateStr).toBe("2026-12-09");
    expect(seven[6]?.dateStr).toBe("2026-12-15");

    expect(thirty).toHaveLength(30);
    expect(thirty[0]?.dateStr).toBe("2026-11-16");
    expect(thirty[29]?.dateStr).toBe("2026-12-15");
  });

  it("validates Founder Office queue filter queries and preserves role access boundaries", () => {
    expect(FounderOfficeQueueFilterQuerySchema.parse({})).toEqual({ days: "7" });
    expect(FounderOfficeQueueFilterQuerySchema.parse({ days: "30", employeeId: "u1", campaignId: "c1" })).toEqual({
      days: "30",
      employeeId: "u1",
      campaignId: "c1",
    });
    expect(() => FounderOfficeQueueFilterQuerySchema.parse({ days: "90" })).toThrow();

    expect(hasPermission("FOUNDER_OFFICE", "audit.view")).toBe(true);
    expect(hasPermission("FOUNDER", "audit.view")).toBe(true);
    expect(hasPermission("EMPLOYEE", "audit.view")).toBe(false);
  });
});

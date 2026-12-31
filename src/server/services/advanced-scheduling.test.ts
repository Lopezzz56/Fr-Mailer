import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  CampaignScheduleConfigSchema,
  DEFAULT_ALLOWED_DAYS,
  buildSchedulePreview,
  calculateStepScheduledTime,
  getZonedParts,
  isAfterEndDate,
  isWithinAllowedDays,
  nextAllowedWindowTime,
  zonedWallTimeToUtc,
} from "../../shared/scheduling.js";

const mockTx = {
  campaign: { findUnique: vi.fn().mockResolvedValue(null), update: vi.fn() },
  campaignSequenceStep: { updateMany: vi.fn(), findMany: vi.fn() },
  send: { updateMany: vi.fn(), findMany: vi.fn(), update: vi.fn() },
  campaignRecipientState: { findMany: vi.fn(), updateMany: vi.fn() },
  auditLog: { create: vi.fn() },
  $executeRaw: vi.fn().mockResolvedValue(1),
  $queryRaw: vi.fn(async () => {
    const c = await mockPrisma.campaign.findUnique();
    return c ? [{ id: c.id, status: c.status }] : [];
  }),
};

const mockPrisma = {
  campaign: { findUnique: vi.fn() },
  $transaction: vi.fn(async (fn: (tx: typeof mockTx) => Promise<unknown>) => fn(mockTx)),
};

vi.mock("../db.js", () => ({ default: mockPrisma }));
vi.mock("../lib/audit.js", () => ({ audit: vi.fn() }));

const { rescheduleRemainingCampaign } = await import("./campaign-service.js");

describe("Advanced Sending & Follow-up Scheduling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("schedules Initial Monday 9:00 PM -> Follow-up 1 Wednesday 10:00 AM -> Follow-up 2 Friday 10:30 AM in Asia/Kolkata", () => {
    // Monday, Dec 14, 2026 at 21:00 IST
    const monday9pmIst = zonedWallTimeToUtc(
      { year: 2026, month: 12, day: 14, hour: 21, minute: 0 },
      "Asia/Kolkata"
    );
    expect(monday9pmIst.toISOString()).toBe("2026-12-14T15:30:00.000Z");

    const preview = buildSchedulePreview({
      timezone: "Asia/Kolkata",
      initialSendAt: monday9pmIst.toISOString(),
      endDate: null,
      steps: [
        {
          stepIndex: 1,
          delayDays: 2,
          delayBusinessDaysOnly: true,
          preferredTime: "10:00",
          allowedDays: DEFAULT_ALLOWED_DAYS,
        },
        {
          stepIndex: 2,
          delayDays: 2,
          delayBusinessDaysOnly: true,
          preferredTime: "10:30",
          allowedDays: DEFAULT_ALLOWED_DAYS,
        },
      ],
    });

    expect(preview).toHaveLength(3);
    // Step 1: Wednesday Dec 16, 2026 10:00 IST (04:30 UTC)
    expect(preview[1]?.scheduledAt).toBe("2026-12-16T04:30:00.000Z");
    // Step 2: Friday Dec 18, 2026 10:30 IST (05:00 UTC)
    expect(preview[2]?.scheduledAt).toBe("2026-12-18T05:00:00.000Z");
  });

  it("handles DST transitions accurately in America/New_York", () => {
    // March 6, 2026 10:00 EST (UTC-5) -> +2 business days = March 10, 2026 10:00 EDT (UTC-4, after March 8 DST spring forward)
    const beforeDst = zonedWallTimeToUtc(
      { year: 2026, month: 3, day: 6, hour: 10, minute: 0 },
      "America/New_York"
    );
    expect(beforeDst.toISOString()).toBe("2026-03-06T15:00:00.000Z");

    const afterDst = calculateStepScheduledTime({
      baseDate: beforeDst,
      delayDays: 2,
      delayBusinessDaysOnly: true,
      preferredTime: "10:00",
      allowedDays: DEFAULT_ALLOWED_DAYS,
      timezone: "America/New_York",
    });

    const parts = getZonedParts(afterDst, "America/New_York");
    expect(parts.year).toBe(2026);
    expect(parts.month).toBe(3);
    expect(parts.day).toBe(10);
    expect(parts.hour).toBe(10);
    expect(parts.minute).toBe(0);
    expect(afterDst.toISOString()).toBe("2026-03-10T14:00:00.000Z");
  });

  it("holds weekend calendar-day delays and delayed sends until the next permitted weekday", () => {
    // Thursday Dec 17, 2026 10:00 IST + 2 calendar days = Saturday Dec 19 -> held until Monday Dec 21 09:30 IST
    const thursday = zonedWallTimeToUtc(
      { year: 2026, month: 12, day: 17, hour: 10, minute: 0 },
      "Asia/Kolkata"
    );
    const scheduled = calculateStepScheduledTime({
      baseDate: thursday,
      delayDays: 2,
      delayBusinessDaysOnly: false,
      preferredTime: "09:30",
      allowedDays: [1, 2, 3, 4, 5],
      timezone: "Asia/Kolkata",
    });
    const parts = getZonedParts(scheduled, "Asia/Kolkata");
    expect(parts.day).toBe(21);
    expect(parts.dayOfWeek).toBe(1); // Monday
    expect(parts.hour).toBe(9);
    expect(parts.minute).toBe(30);

    // Delayed send checked on Saturday Dec 19 -> outside allowed days -> nextAllowedWindowTime moves to Monday
    const saturday = zonedWallTimeToUtc(
      { year: 2026, month: 12, day: 19, hour: 14, minute: 0 },
      "Asia/Kolkata"
    );
    expect(isWithinAllowedDays(saturday, [1, 2, 3, 4, 5], "Asia/Kolkata")).toBe(false);
    const heldUntil = nextAllowedWindowTime({
      fromDate: saturday,
      preferredTime: "10:00",
      allowedDays: [1, 2, 3, 4, 5],
      timezone: "Asia/Kolkata",
    });
    const heldParts = getZonedParts(heldUntil, "Asia/Kolkata");
    expect(heldParts.day).toBe(21);
    expect(heldParts.dayOfWeek).toBe(1);
  });

  it("enforces optional sequence end date in the configured timezone", () => {
    const monday = zonedWallTimeToUtc(
      { year: 2026, month: 12, day: 14, hour: 10, minute: 0 },
      "Asia/Kolkata"
    );
    const preview = buildSchedulePreview({
      timezone: "Asia/Kolkata",
      initialSendAt: monday.toISOString(),
      endDate: "2026-12-17",
      steps: [
        { stepIndex: 1, delayDays: 2, delayBusinessDaysOnly: true, preferredTime: "10:00", allowedDays: DEFAULT_ALLOWED_DAYS },
        { stepIndex: 2, delayDays: 3, delayBusinessDaysOnly: true, preferredTime: "10:00", allowedDays: DEFAULT_ALLOWED_DAYS },
      ],
    });
    expect(preview[1]?.skippedAfterEndDate).toBe(false); // Dec 16 <= Dec 17
    expect(preview[2]?.skippedAfterEndDate).toBe(true); // Dec 21 > Dec 17
    expect(isAfterEndDate(new Date(preview[2]!.scheduledAt), "2026-12-17", "Asia/Kolkata")).toBe(true);
  });

  it("reschedules remaining unsent follow-ups on paused/sending campaigns without touching sent, replied, bounced, or suppressed recipients", async () => {
    mockPrisma.campaign.findUnique.mockResolvedValue({ id: "camp-1", status: "PAUSED" });
    mockTx.send.findMany
      .mockResolvedValueOnce([
        { id: "fu-active", email: "active@hotel.com", stepIndex: 1 },
        { id: "fu-replied", email: "replied@hotel.com", stepIndex: 1 },
        { id: "fu-bounced", email: "bounced@hotel.com", stepIndex: 1 },
        { id: "fu-suppressed", email: "supp@hotel.com", stepIndex: 1 },
      ])
      .mockResolvedValueOnce([
        { email: "active@hotel.com", stepIndex: 0, sentAt: new Date("2026-12-14T15:30:00.000Z"), messageId: "<m1>" },
        { email: "replied@hotel.com", stepIndex: 0, sentAt: new Date("2026-12-14T15:30:00.000Z"), messageId: "<m2>" },
        { email: "bounced@hotel.com", stepIndex: 0, sentAt: new Date("2026-12-14T15:30:00.000Z"), messageId: "<m3>" },
        { email: "supp@hotel.com", stepIndex: 0, sentAt: new Date("2026-12-14T15:30:00.000Z"), messageId: "<m4>" },
      ]);
    mockTx.campaignRecipientState.findMany.mockResolvedValue([
      { email: "active@hotel.com", state: "FOLLOW_UP_SCHEDULED" },
      { email: "replied@hotel.com", state: "REPLY_RECEIVED" },
      { email: "bounced@hotel.com", state: "BOUNCED" },
      { email: "supp@hotel.com", state: "SUPPRESSED" },
    ]);
    mockTx.campaignSequenceStep.findMany.mockResolvedValue([
      { stepIndex: 1, delayDays: 2, delayBusinessDaysOnly: true },
    ]);

    mockTx.send.updateMany.mockResolvedValue({ count: 1 });
    mockTx.campaignRecipientState.updateMany.mockResolvedValue({ count: 1 });

    const res = await rescheduleRemainingCampaign({ user: { id: "u1" } } as any, "camp-1", {
      timezone: "Asia/Kolkata",
      initialSendAt: null,
      endDate: null,
      steps: [
        { stepIndex: 1, delayDays: 3, delayBusinessDaysOnly: true, preferredTime: "11:00", allowedDays: DEFAULT_ALLOWED_DAYS },
      ],
    });

    expect(res).toEqual({ updatedInitial: 0, updatedFollowUps: 1, cancelledPastEndDate: 0 });
    expect(mockTx.send.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["fu-active"] }, status: "PENDING" },
      data: { scheduledFor: new Date("2026-12-17T05:30:00.000Z") },
    });
    expect(mockTx.campaignRecipientState.updateMany).toHaveBeenCalledWith({
      where: {
        campaignId: "camp-1",
        email: { in: ["active@hotel.com"] },
        state: { in: ["FOLLOW_UP_SCHEDULED", "AWAITING_APPROVAL", "PAUSED"] },
      },
      data: { nextActionAt: new Date("2026-12-17T05:30:00.000Z") },
    });
  });

  it("rejects invalid dates and invalid timezones in CampaignScheduleConfigSchema", () => {
    expect(() =>
      CampaignScheduleConfigSchema.parse({ timezone: "Invalid/Zone", steps: [] })
    ).toThrow(/Invalid IANA timezone/);
    expect(() =>
      CampaignScheduleConfigSchema.parse({ timezone: "Asia/Kolkata", endDate: "17-12-2026", steps: [] })
    ).toThrow(/YYYY-MM-DD/);
    expect(
      CampaignScheduleConfigSchema.parse({ timezone: "Asia/Kolkata", initialSendAt: "", endDate: "", steps: [] })
    ).toEqual({ timezone: "Asia/Kolkata", initialSendAt: null, endDate: null, steps: [] });
  });

  it("rejects rescheduling completed or draft campaigns", async () => {
    mockPrisma.campaign.findUnique.mockResolvedValue({ id: "camp-done", status: "COMPLETED" });
    await expect(
      rescheduleRemainingCampaign({ user: { id: "u1" } } as any, "camp-done", {
        timezone: "Asia/Kolkata",
        steps: [],
      })
    ).rejects.toThrow(/Only approved, sending, or paused campaigns/);
  });
});

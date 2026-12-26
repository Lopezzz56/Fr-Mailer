import { describe, it, expect, beforeEach } from "vitest";
import prisma from "../db.js";
import { buildApprovedSequenceSnapshot, parseApprovedSequenceSnapshot } from "./sequence-snapshot.js";
import { onStepSent } from "./sequence-service.js";
import { rescheduleRemainingCampaign } from "./campaign-service.js";
import { updateConversation, isMeetingBooked } from "./conversation-service.js";
import { getCampaignAnalytics } from "./analytics-service.js";
import { listCampaignRecipients } from "./campaign-recipients.js";
import { acquireRecipientLock } from "../lib/recipient-lock.js";
import { storedAttachments } from "./template-storage.js";
import { formatDateKeyInZone, getZonedParts } from "../../shared/scheduling.js";
import type { Request } from "express";

function fakeReq(userId: string): Request {
  return {
    user: { id: userId, email: "sched@focusrealm.test", name: "Sched Tester", role: "FOUNDER", status: "ACTIVE" },
    headers: {},
    ip: "127.0.0.1",
  } as unknown as Request;
}

describe("PR #6 — Sequence Scheduling & Meeting Stop (PostgreSQL Integration)", () => {
  beforeEach(async () => {
    await prisma.conversationMessage.deleteMany({});
    await prisma.conversation.deleteMany({});
    await prisma.sendEvent.deleteMany({});
    await prisma.send.deleteMany({});
    await prisma.campaignRecipientState.deleteMany({});
    await prisma.campaignSequenceStep.deleteMany({});
    await prisma.campaignTemplate.deleteMany({});
    await prisma.campaign.deleteMany({});
    await prisma.listMembership.deleteMany({});
    await prisma.contactList.deleteMany({});
    await prisma.contact.deleteMany({});
    await prisma.suppressionEntry.deleteMany({});
    await prisma.template.deleteMany({});
  });

  async function seedCampaignFixture(opts?: {
    approvalSchedule?: {
      timezone: string;
      initialSendAt: string | null;
      endDate: string | null;
      steps: Array<{
        stepIndex: number;
        delayDays: number;
        delayBusinessDaysOnly: boolean;
        preferredTime: string;
        allowedDays: number[];
      }>;
    } | null;
  }) {
    const user = await prisma.user.upsert({
      where: { email: "sched@focusrealm.test" },
      update: {},
      create: {
        email: "sched@focusrealm.test",
        name: "Sched Tester",
        role: "FOUNDER",
        passwordHash: "not-used",
        status: "ACTIVE",
      },
    });
    const t0 = await prisma.template.create({
      data: {
        name: `Sched Main ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        subject: "Initial Subject",
        bodyHtml: "<p>INITIAL APPROVED CONTENT</p>",
        bodyText: "INITIAL APPROVED CONTENT",
        version: 1,
        createdById: user.id,
      },
    });
    const t1 = await prisma.template.create({
      data: {
        name: `Sched FU1 ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        subject: "FU1 Subject",
        bodyHtml: "<p>FROZEN FOLLOW-UP CONTENT</p>",
        bodyText: "FROZEN FOLLOW-UP CONTENT",
        version: 3,
        createdById: user.id,
      },
    });
    const list = await prisma.contactList.create({
      data: { name: `Sched List ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, createdById: user.id },
    });
    const contactA = await prisma.contact.create({
      data: { email: "alpha@hotel-pr6.com", firstName: "Alpha", emailVerificationStatus: "VALID", emailVerifiedAt: new Date() },
    });
    const contactB = await prisma.contact.create({
      data: { email: "beta@hotel-pr6.com", firstName: "Beta", emailVerificationStatus: "VALID", emailVerifiedAt: new Date() },
    });
    await prisma.listMembership.createMany({
      data: [
        { contactId: contactA.id, contactListId: list.id },
        { contactId: contactB.id, contactListId: list.id },
      ],
    });

    const approvalSchedule = opts?.approvalSchedule ?? {
      timezone: "Asia/Kolkata",
      initialSendAt: null,
      endDate: null,
      steps: [{ stepIndex: 1, delayDays: 2, delayBusinessDaysOnly: true, preferredTime: "10:00", allowedDays: [1, 2, 3, 4, 5] }],
    };

    const snapshot = buildApprovedSequenceSnapshot({
      approvalHash: "pr6-approval-hash",
      approvedAt: new Date("2026-12-20T09:00:00.000Z"),
      scheduleConfig: approvalSchedule,
      sequenceSteps: [
        { stepIndex: 0, purpose: "Initial", delayDays: 0, delayBusinessDaysOnly: true, subjectMode: "STANDALONE", customSubject: null, templateId: t0.id, template: t0 },
        { stepIndex: 1, purpose: "Follow-up 1", delayDays: 2, delayBusinessDaysOnly: true, subjectMode: "THREADED", customSubject: null, templateId: t1.id, template: t1 },
      ],
      storedAttachmentsFn: storedAttachments,
    });

    const campaign = await prisma.campaign.create({
      data: {
        name: `PR6 Campaign ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        status: "SENDING",
        outreachType: "CUSTOMER_OUTREACH",
        automationMode: "AUTOMATIC",
        templateId: t0.id,
        contactListId: list.id,
        fromName: "FocusRealm",
        createdById: user.id,
        scheduleConfig: approvalSchedule,
        approvedSequenceSnapshot: snapshot as any,
        sequenceSteps: {
          create: [
            { stepIndex: 0, purpose: "Initial", delayDays: 0, delayBusinessDaysOnly: true, subjectMode: "STANDALONE", templateId: t0.id },
            { stepIndex: 1, purpose: "Follow-up 1", delayDays: 2, delayBusinessDaysOnly: true, subjectMode: "THREADED", templateId: t1.id },
          ],
        },
      },
    });

    return { user, t0, t1, list, contactA, contactB, campaign, snapshot };
  }

  it("uses updated custom timezone, allowed weekdays, and preferred window from rescheduleRemainingCampaign while preserving approved email content", async () => {
    const { user, campaign, contactA, t0, t1 } = await seedCampaignFixture();

    // Reschedule to America/New_York, Mon/Wed/Fri only, 14:30 local time, 1 calendar day delay
    const newSchedule = {
      timezone: "America/New_York",
      initialSendAt: null,
      endDate: null,
      steps: [{ stepIndex: 1, delayDays: 1, delayBusinessDaysOnly: false, preferredTime: "14:30", allowedDays: [1, 3, 5] }],
    };

    await rescheduleRemainingCampaign(fakeReq(user.id), campaign.id, newSchedule);

    // Mutate the live template AFTER reschedule to confirm frozen content snapshot is untouched
    await prisma.template.update({
      where: { id: t1.id },
      data: { bodyHtml: "<p>MUTATED TEMPLATE</p>", bodyText: "MUTATED TEMPLATE" },
    });

    const refreshed = await prisma.campaign.findUniqueOrThrow({ where: { id: campaign.id } });
    const parsedSnap = parseApprovedSequenceSnapshot(refreshed.approvedSequenceSnapshot);
    expect(parsedSnap?.approvalHash).toBe("pr6-approval-hash");
    expect(parsedSnap?.scheduleConfig?.timezone).toBe("America/New_York");
    expect(parsedSnap?.steps[1]?.bodyHtml).toBe("<p>FROZEN FOLLOW-UP CONTENT</p>");

    // Step 0 sent on Monday 2026-12-21T15:00:00Z (10:00 EST). +1 calendar day = Tuesday (not allowed!)
    // -> must advance to Wednesday 2026-12-23 at 14:30 EST (America/New_York)
    const s0 = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        subject: "Initial Subject",
        html: "<p>INITIAL APPROVED CONTENT</p>",
        text: "INITIAL APPROVED CONTENT",
        messageId: `<pr6-s0-${Date.now()}@focusrealm.org>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-21T15:00:00.000Z"),
        templateId: t0.id,
      },
    });

    // Call onStepSent TWICE to verify idempotency (no duplicate follow-up sends)
    await onStepSent(s0.id);
    await onStepSent(s0.id);

    const followUps = await prisma.send.findMany({
      where: { campaignId: campaign.id, email: contactA.email, stepIndex: 1 },
    });
    expect(followUps).toHaveLength(1);
    const fu = followUps[0]!;
    expect(fu.html).toContain("FROZEN FOLLOW-UP CONTENT");
    expect(fu.html).not.toContain("MUTATED TEMPLATE");

    const nyParts = getZonedParts(fu.scheduledFor!, "America/New_York");
    expect(nyParts.year).toBe(2026);
    expect(nyParts.month).toBe(12);
    expect(nyParts.day).toBe(23); // Wednesday (skipped Tuesday!)
    expect(nyParts.dayOfWeek).toBe(3); // Wed
    expect(nyParts.hour).toBe(14);
    expect(nyParts.minute).toBe(30);
  });

  it("reschedules already-queued pending follow-ups and respects campaign endDate", async () => {
    const { user, campaign, contactA, t0, t1 } = await seedCampaignFixture();

    await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        subject: "Initial Subject",
        html: "<p>Init</p>",
        text: "Init",
        messageId: `<pr6-end-s0-${Date.now()}@focusrealm.org>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-21T15:00:00.000Z"),
        templateId: t0.id,
      },
    });
    const pendingFu = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        subject: "FU1",
        html: "<p>FU1</p>",
        text: "FU1",
        messageId: `<pr6-end-s1-${Date.now()}@focusrealm.org>`,
        status: "PENDING",
        stepIndex: 1,
        scheduledFor: new Date("2026-12-25T15:00:00.000Z"),
        templateId: t1.id,
      },
    });
    await prisma.campaignRecipientState.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        state: "FOLLOW_UP_SCHEDULED",
        currentStepIndex: 0,
        nextStepIndex: 1,
        nextActionAt: pendingFu.scheduledFor,
      },
    });

    // End date 2026-12-22 in UTC -> Step 1 (+2 business days = 2026-12-23) is AFTER end date and must be cancelled
    const result = await rescheduleRemainingCampaign(fakeReq(user.id), campaign.id, {
      timezone: "UTC",
      initialSendAt: null,
      endDate: "2026-12-22",
      steps: [{ stepIndex: 1, delayDays: 2, delayBusinessDaysOnly: true, preferredTime: "10:00", allowedDays: [1, 2, 3, 4, 5] }],
    });

    expect(result.cancelledPastEndDate).toBe(1);
    const updatedFu = await prisma.send.findUniqueOrThrow({ where: { id: pendingFu.id } });
    expect(updatedFu.status).toBe("CANCELLED");
    expect(updatedFu.skipReason).toBe("After sequence end date");
    const updatedState = await prisma.campaignRecipientState.findUniqueOrThrow({
      where: { campaignId_email: { campaignId: campaign.id, email: contactA.email } },
    });
    expect(updatedState.state).toBe("COMPLETED");
  });

  it("stops pending follow-ups when a meeting is booked, leaves other recipients unaffected, is idempotent, and cancellation does not restart", async () => {
    const { campaign, contactA, contactB, t0, t1 } = await seedCampaignFixture();

    const s0A = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        subject: "Init A",
        html: "<p>Init A</p>",
        text: "Init A",
        messageId: `<pr6-m-s0a-${Date.now()}@focusrealm.org>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-21T10:00:00.000Z"),
        templateId: t0.id,
      },
    });
    const fuA = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        subject: "FU A",
        html: "<p>FU A</p>",
        text: "FU A",
        messageId: `<pr6-m-fua-${Date.now()}@focusrealm.org>`,
        status: "PENDING",
        stepIndex: 1,
        scheduledFor: new Date("2026-12-24T10:00:00.000Z"),
        templateId: t1.id,
      },
    });
    const fuB = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contactB.id,
        email: contactB.email,
        subject: "FU B",
        html: "<p>FU B</p>",
        text: "FU B",
        messageId: `<pr6-m-fub-${Date.now()}@focusrealm.org>`,
        status: "PENDING",
        stepIndex: 1,
        scheduledFor: new Date("2026-12-24T10:00:00.000Z"),
        templateId: t1.id,
      },
    });

    await prisma.campaignRecipientState.createMany({
      data: [
        { campaignId: campaign.id, contactId: contactA.id, email: contactA.email, state: "FOLLOW_UP_SCHEDULED", currentStepIndex: 0, nextStepIndex: 1, nextActionAt: fuA.scheduledFor },
        { campaignId: campaign.id, contactId: contactB.id, email: contactB.email, state: "FOLLOW_UP_SCHEDULED", currentStepIndex: 0, nextStepIndex: 1, nextActionAt: fuB.scheduledFor },
      ],
    });

    const conv = await prisma.conversation.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        recipientEmail: contactA.email,
        subject: "Init A",
        status: "NEEDS_REPLY",
        initialSendId: s0A.id,
      },
    });

    // Book meeting (twice to prove idempotency)
    await updateConversation(conv.id, { status: "MEETING_SCHEDULED", meetingStatus: "BOOKED", meetingAt: new Date("2026-12-28T10:00:00.000Z") });
    await updateConversation(conv.id, { meetingNotes: "Confirmed via calendar" });

    // Alpha's sent history preserved; pending follow-up cancelled; state CANCELLED
    expect((await prisma.send.findUniqueOrThrow({ where: { id: s0A.id } })).status).toBe("SENT");
    const refreshedFuA = await prisma.send.findUniqueOrThrow({ where: { id: fuA.id } });
    expect(refreshedFuA.status).toBe("CANCELLED");
    expect(refreshedFuA.skipReason).toContain("Meeting booked");
    const refreshedStateA = await prisma.campaignRecipientState.findUniqueOrThrow({
      where: { campaignId_email: { campaignId: campaign.id, email: contactA.email } },
    });
    expect(refreshedStateA.state).toBe("CANCELLED");

    // Beta is completely unaffected
    expect((await prisma.send.findUniqueOrThrow({ where: { id: fuB.id } })).status).toBe("PENDING");
    expect((await prisma.campaignRecipientState.findUniqueOrThrow({
      where: { campaignId_email: { campaignId: campaign.id, email: contactB.email } },
    })).state).toBe("FOLLOW_UP_SCHEDULED");

    // Cancelling the meeting MUST NOT restart the sequence
    await updateConversation(conv.id, { meetingStatus: "CANCELLED" });
    expect(isMeetingBooked({ status: "MEETING_SCHEDULED", meetingStatus: "CANCELLED", meetingAt: new Date() })).toBe(false);
    expect((await prisma.send.findUniqueOrThrow({ where: { id: fuA.id } })).status).toBe("CANCELLED");
    expect((await prisma.campaignRecipientState.findUniqueOrThrow({
      where: { campaignId_email: { campaignId: campaign.id, email: contactA.email } },
    })).state).toBe("CANCELLED");
  });

  it("prevents onStepSent from scheduling a follow-up when a meeting is already booked", async () => {
    const { campaign, contactA, t0 } = await seedCampaignFixture();

    const s0 = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        subject: "Init",
        html: "<p>Init</p>",
        text: "Init",
        messageId: `<pr6-os-s0-${Date.now()}@focusrealm.org>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-21T10:00:00.000Z"),
        templateId: t0.id,
      },
    });
    await prisma.campaignRecipientState.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        state: "INITIAL_SENT",
        currentStepIndex: 0,
        lastSentAt: s0.sentAt,
      },
    });
    await prisma.conversation.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        recipientEmail: contactA.email,
        subject: "Init",
        status: "MEETING_SCHEDULED",
        meetingStatus: "BOOKED",
        meetingAt: new Date("2026-12-29T10:00:00.000Z"),
        initialSendId: s0.id,
      },
    });

    await onStepSent(s0.id);

    const followUps = await prisma.send.findMany({
      where: { campaignId: campaign.id, email: contactA.email, stepIndex: 1 },
    });
    expect(followUps).toHaveLength(0);
    const s0After = await prisma.send.findUniqueOrThrow({ where: { id: s0.id } });
    expect(s0After.followUpScheduledAt).not.toBeNull();
    const state = await prisma.campaignRecipientState.findUniqueOrThrow({
      where: { campaignId_email: { campaignId: campaign.id, email: contactA.email } },
    });
    expect(state.state).toBe("CANCELLED");
  });

  it("stops onStepSent and marks followUpScheduledAt when scheduled time exceeds endDate", async () => {
    const { campaign, contactA, t0 } = await seedCampaignFixture({
      approvalSchedule: {
        timezone: "America/New_York",
        initialSendAt: null,
        endDate: "2026-12-22",
        steps: [{ stepIndex: 1, delayDays: 2, delayBusinessDaysOnly: true, preferredTime: "10:00", allowedDays: [1, 2, 3, 4, 5] }],
      },
    });

    const s0 = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        subject: "Init",
        html: "<p>Init</p>",
        text: "Init",
        messageId: `<pr6-end-os-${Date.now()}@focusrealm.org>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-21T15:00:00.000Z"),
        followUpRecoveryNeeded: true,
        templateId: t0.id,
      },
    });

    await onStepSent(s0.id);

    expect(formatDateKeyInZone(new Date("2026-12-23T15:00:00.000Z"), "America/New_York") > "2026-12-22").toBe(true);
    const followUps = await prisma.send.findMany({ where: { campaignId: campaign.id, email: contactA.email, stepIndex: 1 } });
    expect(followUps).toHaveLength(0);
    const s0After = await prisma.send.findUniqueOrThrow({ where: { id: s0.id } });
    expect(s0After.followUpScheduledAt).not.toBeNull();
    expect(s0After.followUpRecoveryNeeded).toBe(false);
  });

  it("serializes concurrent onStepSent and meeting booking via advisory lock so no pending follow-up survives", async () => {
    const { campaign, contactA, t0 } = await seedCampaignFixture();

    const s0 = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        subject: "Race Init",
        html: "<p>Init</p>",
        text: "Init",
        messageId: `<pr6-race-s0-${Date.now()}@focusrealm.org>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-21T10:00:00.000Z"),
        templateId: t0.id,
      },
    });
    await prisma.campaignRecipientState.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        state: "INITIAL_SENT",
        currentStepIndex: 0,
        lastSentAt: s0.sentAt,
      },
    });
    const conv = await prisma.conversation.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        recipientEmail: contactA.email,
        subject: "Race Init",
        status: "NEEDS_REPLY",
        initialSendId: s0.id,
      },
    });

    // Fire follow-up creation and meeting booking concurrently against PostgreSQL 16
    await Promise.all([
      onStepSent(s0.id),
      updateConversation(conv.id, {
        status: "MEETING_SCHEDULED",
        meetingStatus: "BOOKED",
        meetingAt: new Date("2026-12-30T10:00:00.000Z"),
      }),
    ]);

    // Now cancel the meeting — must NOT leave any pending follow-up or restart the sequence
    const cancelledDto = await updateConversation(conv.id, { meetingStatus: "CANCELLED" });
    expect(cancelledDto.status).toBe("CLOSED");
    expect(cancelledDto.meetingStatus).toBe("CANCELLED");

    const pendingFollowUps = await prisma.send.findMany({
      where: { campaignId: campaign.id, email: contactA.email, stepIndex: { gt: 0 }, status: "PENDING" },
    });
    expect(pendingFollowUps).toHaveLength(0);

    const state = await prisma.campaignRecipientState.findUniqueOrThrow({
      where: { campaignId_email: { campaignId: campaign.id, email: contactA.email } },
    });
    expect(state.state).toBe("CANCELLED");
  });

  it("blocks dispatch-start gate under the same advisory lock until meeting booking commits", async () => {
    const { campaign, contactA, t0, t1 } = await seedCampaignFixture();

    const claimedFu = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        subject: "FU1",
        html: "<p>FU1</p>",
        text: "FU1",
        messageId: `<pr6-lock-fu1-${Date.now()}@focusrealm.org>`,
        status: "CLAIMED",
        attempts: 1,
        stepIndex: 1,
        scheduledFor: new Date("2026-12-24T10:00:00.000Z"),
        templateId: t1.id,
      },
    });
    await prisma.campaignRecipientState.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        state: "FOLLOW_UP_SCHEDULED",
        currentStepIndex: 0,
        nextStepIndex: 1,
        nextActionAt: claimedFu.scheduledFor,
      },
    });
    const conv = await prisma.conversation.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        recipientEmail: contactA.email,
        subject: "Init",
        status: "NEEDS_REPLY",
        initialSendId: null,
      },
    });
    const events: string[] = [];

    // Transaction A holds the advisory lock, books the meeting, and commits after a brief pause
    const bookingTx = prisma.$transaction(async (tx) => {
      await acquireRecipientLock(tx, campaign.id, contactA.email);
      events.push("booking-lock-acquired");
      await new Promise((r) => setTimeout(r, 120));
      await tx.conversation.update({
        where: { id: conv.id },
        data: { status: "MEETING_SCHEDULED", meetingStatus: "BOOKED", meetingAt: new Date("2026-12-30T10:00:00.000Z") },
      });
      await tx.campaignRecipientState.updateMany({
        where: { campaignId: campaign.id, email: contactA.email },
        data: { state: "CANCELLED", cancelledReason: "Meeting booked", nextActionAt: null, nextStepIndex: null },
      });
      events.push("booking-committing");
    });

    // Give Transaction A a head start to acquire the lock
    await new Promise((r) => setTimeout(r, 30));

    // Transaction B represents the worker's dispatch-start gate
    const dispatchGateTx = prisma.$transaction(async (tx) => {
      await acquireRecipientLock(tx, campaign.id, contactA.email);
      events.push("dispatch-gate-acquired");
      const freshConv = await tx.conversation.findUnique({
        where: { id: conv.id },
        select: { status: true, meetingStatus: true, meetingAt: true },
      });
      if (isMeetingBooked(freshConv)) {
        await tx.send.updateMany({
          where: { id: claimedFu.id, status: "CLAIMED", attempts: 1 },
          data: { status: "CANCELLED", skipReason: "Meeting booked — follow-up stopped" },
        });
        events.push("dispatch-aborted");
        return "skipped";
      }
      return "proceed";
    });

    const [, gateResult] = await Promise.all([bookingTx, dispatchGateTx]);
    expect(gateResult).toBe("skipped");
    expect(events).toEqual([
      "booking-lock-acquired",
      "booking-committing",
      "dispatch-gate-acquired",
      "dispatch-aborted",
    ]);
    const refreshed = await prisma.send.findUniqueOrThrow({ where: { id: claimedFu.id } });
    expect(refreshed.status).toBe("CANCELLED");
    // Ensure unrelated stepIndex 0 / t0 reference stays unused
    expect(t0.id).toBeTruthy();
  });

  it("keeps campaign analytics and recipient status consistent when a booked meeting is cancelled", async () => {
    const { campaign, contactA, t0 } = await seedCampaignFixture();

    const s0 = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        subject: "Init",
        html: "<p>Init</p>",
        text: "Init",
        messageId: `<pr6-an-s0-${Date.now()}@focusrealm.org>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-21T10:00:00.000Z"),
        repliedAt: new Date("2026-12-21T12:00:00.000Z"),
        templateId: t0.id,
      },
    });
    await prisma.sendEvent.create({
      data: {
        sendId: s0.id,
        type: "REPLY",
        occurredAt: new Date("2026-12-21T12:00:00.000Z"),
        detail: { classification: "POSITIVE", meetingBooked: false },
      },
    });
    const conv = await prisma.conversation.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        recipientEmail: contactA.email,
        subject: "Init",
        status: "NEEDS_REPLY",
        initialSendId: s0.id,
      },
    });

    await updateConversation(conv.id, {
      status: "MEETING_SCHEDULED",
      meetingStatus: "BOOKED",
      meetingAt: new Date("2026-12-29T10:00:00.000Z"),
    });

    const bookedAnalytics = await getCampaignAnalytics(campaign.id);
    expect(bookedAnalytics.meetingsBookedCount).toBe(1);
    expect(bookedAnalytics.outcomeBreakdown?.meetingBooked).toBe(1);
    const bookedRecipients = await listCampaignRecipients(campaign.id, { page: 1, pageSize: 20 });
    expect(bookedRecipients.items[0]?.nextActionLabel).toBe("Meeting scheduled");

    // Cancel the meeting
    await updateConversation(conv.id, { meetingStatus: "CANCELLED" });

    const cancelledAnalytics = await getCampaignAnalytics(campaign.id);
    expect(cancelledAnalytics.meetingsBookedCount).toBe(0);
    expect(cancelledAnalytics.outcomeBreakdown?.meetingBooked).toBe(0);
    const cancelledRecipients = await listCampaignRecipients(campaign.id, { page: 1, pageSize: 20 });
    expect(cancelledRecipients.items[0]?.nextActionLabel).not.toBe("Meeting scheduled");

    // Historical reply event preserved with meetingOutcome: "CANCELLED"
    const replyEvent = await prisma.sendEvent.findFirstOrThrow({ where: { sendId: s0.id, type: "REPLY" } });
    expect((replyEvent.detail as any).meetingBooked).toBe(false);
    expect((replyEvent.detail as any).meetingOutcome).toBe("CANCELLED");
  });
});

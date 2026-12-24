import { describe, it, expect, beforeEach } from "vitest";
import prisma from "../db.js";
import { buildApprovedSequenceSnapshot } from "./sequence-snapshot.js";
import { initializeRecipientStates, onStepSent, recoverUnscheduledFollowUps } from "./sequence-service.js";
import { storedAttachments } from "./template-storage.js";

describe("P0 — Immutable Approved Sequence Snapshot & Follow-up Recovery (PostgreSQL Integration)", () => {
  beforeEach(async () => {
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

  async function seedSnapshotFixture(withSnapshot = true) {
    const user = await prisma.user.upsert({
      where: { email: "snap-owner@focusrealm.test" },
      update: {},
      create: {
        email: "snap-owner@focusrealm.test",
        name: "Snap Tester",
        role: "FOUNDER",
        passwordHash: "not-used",
        status: "ACTIVE",
      },
    });
    const t0 = await prisma.template.create({
      data: {
        name: "Main Template",
        subject: "Original Subject",
        bodyHtml: "<p>Original Step 0</p>",
        bodyText: "Original Step 0",
        version: 1,
        createdById: user.id,
      },
    });
    const t1 = await prisma.template.create({
      data: {
        name: "Follow-up 1",
        subject: "FU1 Subject",
        bodyHtml: "<p>FROZEN APPROVED FOLLOW-UP 1</p>",
        bodyText: "FROZEN APPROVED FOLLOW-UP 1",
        version: 2,
        attachments: [{ id: "att-1", name: "deck.pdf", contentType: "application/pdf", size: 1234, storageKey: "tpl/deck.pdf" }],
        createdById: user.id,
      },
    });
    const list = await prisma.contactList.create({
      data: { name: "Snap List", createdById: user.id },
    });
    const contact = await prisma.contact.create({
      data: { email: "lead@snap-hotel.com", firstName: "Maya", emailVerificationStatus: "VALID", emailVerifiedAt: new Date() },
    });
    await prisma.listMembership.create({ data: { contactId: contact.id, contactListId: list.id } });

    const scheduleConfig = {
      timezone: "Asia/Kolkata",
      initialSendAt: "2026-12-24T04:30:00.000Z",
      endDate: null,
      steps: [{ stepIndex: 1, delayDays: 3, delayBusinessDaysOnly: true, preferredTime: "10:00", allowedDays: [1, 2, 3, 4, 5] }],
    };

    const snapshot = withSnapshot
      ? buildApprovedSequenceSnapshot({
          approvalHash: "approved-hash-123",
          approvedAt: new Date("2026-12-24T04:00:00.000Z"),
          scheduleConfig,
          sequenceSteps: [
            { stepIndex: 0, purpose: "Initial", delayDays: 0, delayBusinessDaysOnly: true, subjectMode: "STANDALONE", customSubject: null, templateId: t0.id, template: t0 },
            { stepIndex: 1, purpose: "Follow-up 1", delayDays: 3, delayBusinessDaysOnly: true, subjectMode: "THREADED", customSubject: null, templateId: t1.id, template: t1 },
          ],
          storedAttachmentsFn: storedAttachments,
        })
      : null;

    const campaign = await prisma.campaign.create({
      data: {
        name: "Snap Campaign",
        status: "SENDING",
        outreachType: "CUSTOMER_OUTREACH",
        automationMode: "AUTOMATIC",
        templateId: t0.id,
        contactListId: list.id,
        fromName: "Snap Tester",
        fromEmail: "snap@focusrealm.test",
        createdById: user.id,
        scheduleConfig,
        ...(snapshot ? { approvedSequenceSnapshot: snapshot as any } : {}),
        sequenceSteps: {
          create: [
            { stepIndex: 0, purpose: "Initial", delayDays: 0, delayBusinessDaysOnly: true, subjectMode: "STANDALONE", templateId: t0.id },
            { stepIndex: 1, purpose: "Follow-up 1", delayDays: 3, delayBusinessDaysOnly: true, subjectMode: "THREADED", templateId: t1.id },
          ],
        },
      },
    });

    await initializeRecipientStates(campaign.id, [{ contactId: contact.id, email: contact.email }]);
    const s0 = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Original Subject",
        html: "<p>Original Step 0</p>",
        text: "Original Step 0",
        status: "SENT",
        sentAt: new Date("2026-12-24T04:30:00.000Z"),
        followUpScheduledAt: null, // Simulate crash/DB error right after SMTP success!
        followUpRecoveryNeeded: true,
        messageId: "<s0@snap.test>",
        templateId: t0.id,
        templateVersion: 1,
        stepIndex: 0,
      },
    });

    return { t0, t1, contact, campaign, s0 };
  }

  it("renders follow-up from frozen approvedSequenceSnapshot even after template content, attachments, and delays are edited", async () => {
    const { t1, campaign, contact, s0 } = await seedSnapshotFixture(true);

    // Mutate live template & live sequence step delay AFTER approval
    await prisma.template.update({
      where: { id: t1.id },
      data: {
        bodyHtml: "<p>MUTATED POST-APPROVAL CONTENT</p>",
        bodyText: "MUTATED POST-APPROVAL CONTENT",
        version: 99,
        attachments: [],
      },
    });
    await prisma.campaignSequenceStep.update({
      where: { campaignId_stepIndex: { campaignId: campaign.id, stepIndex: 1 } },
      data: { delayDays: 30 },
    });

    await onStepSent(s0.id);

    const fu1 = await prisma.send.findFirstOrThrow({
      where: { campaignId: campaign.id, email: contact.email, stepIndex: 1 },
    });
    expect(fu1.html).toContain("FROZEN APPROVED FOLLOW-UP 1");
    expect(fu1.html).not.toContain("MUTATED POST-APPROVAL CONTENT");
    expect(fu1.templateVersion).toBe(2);
    expect(Array.isArray(fu1.attachments) && (fu1.attachments as any[]).length).toBe(1);
    // Delay stayed frozen at 3 business days (not mutated 30 days!)
    const daysAhead = (fu1.scheduledFor!.getTime() - s0.sentAt!.getTime()) / (24 * 60 * 60 * 1000);
    expect(daysAhead).toBeLessThan(10);

    const refreshedS0 = await prisma.send.findUniqueOrThrow({ where: { id: s0.id } });
    expect(refreshedS0.followUpScheduledAt).not.toBeNull();
  });

  it("recovers unscheduled SENT rows idempotently under concurrent recovery workers without duplicating follow-ups", async () => {
    const { campaign, contact, s0 } = await seedSnapshotFixture(true);

    // Run two recovery workers concurrently
    const [r1, r2] = await Promise.all([
      recoverUnscheduledFollowUps(20),
      recoverUnscheduledFollowUps(20),
    ]);
    expect(r1.failed).toBe(0);
    expect(r2.failed).toBe(0);

    const followUps = await prisma.send.findMany({
      where: { campaignId: campaign.id, email: contact.email, stepIndex: 1 },
    });
    expect(followUps).toHaveLength(1);

    const refreshedS0 = await prisma.send.findUniqueOrThrow({ where: { id: s0.id } });
    expect(refreshedS0.followUpScheduledAt).not.toBeNull();

    // Subsequent recovery scan finds 0 unscheduled rows
    const r3 = await recoverUnscheduledFollowUps(20);
    expect(r3.scanned).toBe(0);
  });

  it("skips follow-up creation during recovery if recipient replied or was suppressed, and marks followUpScheduledAt", async () => {
    const { campaign, contact, s0 } = await seedSnapshotFixture(true);

    await prisma.suppressionEntry.create({
      data: { email: contact.email, reason: "UNSUBSCRIBE", source: "test" },
    });

    const res = await recoverUnscheduledFollowUps(20);
    expect(res.recovered).toBe(1);
    expect(res.failed).toBe(0);

    const followUps = await prisma.send.count({
      where: { campaignId: campaign.id, email: contact.email, stepIndex: 1 },
    });
    expect(followUps).toBe(0);

    const refreshedS0 = await prisma.send.findUniqueOrThrow({ where: { id: s0.id } });
    expect(refreshedS0.followUpScheduledAt).not.toBeNull();
    expect(refreshedS0.followUpRecoveryNeeded).toBe(false);
  });

  it("ignores historical SENT rows (followUpRecoveryNeeded=false) and PAUSED/COMPLETED campaigns", async () => {
    const { campaign, s0 } = await seedSnapshotFixture(true);

    // Case A: Historical row (followUpRecoveryNeeded=false) on SENDING campaign
    await prisma.send.update({ where: { id: s0.id }, data: { followUpRecoveryNeeded: false } });
    const rHist = await recoverUnscheduledFollowUps(20);
    expect(rHist.scanned).toBe(0);
    expect(await prisma.send.count({ where: { campaignId: campaign.id, stepIndex: 1 } })).toBe(0);

    // Case B: New interrupted row on PAUSED campaign
    await prisma.send.update({ where: { id: s0.id }, data: { followUpRecoveryNeeded: true } });
    await prisma.campaign.update({ where: { id: campaign.id }, data: { status: "PAUSED" } });
    const rPaused = await recoverUnscheduledFollowUps(20);
    expect(rPaused.scanned).toBe(0);

    // Case C: New interrupted row on COMPLETED campaign
    await prisma.campaign.update({ where: { id: campaign.id }, data: { status: "COMPLETED" } });
    const rCompleted = await recoverUnscheduledFollowUps(20);
    expect(rCompleted.scanned).toBe(0);
  });

  it("stops endless retries on permanent SEQUENCE_GAP without falsely setting followUpScheduledAt", async () => {
    const { t1, campaign, s0 } = await seedSnapshotFixture(false);
    // Create a gap: Step 0 exists, Step 1 deleted, Step 2 exists
    await prisma.campaignSequenceStep.delete({
      where: { campaignId_stepIndex: { campaignId: campaign.id, stepIndex: 1 } },
    });
    await prisma.campaignSequenceStep.create({
      data: {
        campaignId: campaign.id,
        stepIndex: 2,
        purpose: "Follow-up 2",
        delayDays: 3,
        delayBusinessDaysOnly: true,
        subjectMode: "THREADED",
        templateId: t1.id,
      },
    });

    const res = await recoverUnscheduledFollowUps(20);
    expect(res.scanned).toBe(1);
    expect(res.failed).toBe(1);
    expect(res.recovered).toBe(0);

    const refreshed = await prisma.send.findUniqueOrThrow({ where: { id: s0.id } });
    expect(refreshed.followUpScheduledAt).toBeNull();
    expect(refreshed.followUpRecoveryNeeded).toBe(false);
    expect(refreshed.lastError).toMatch(/manual review required/i);

    // Next recovery pass must NOT retry the permanently failed row
    const res2 = await recoverUnscheduledFollowUps(20);
    expect(res2.scanned).toBe(0);
  });
});

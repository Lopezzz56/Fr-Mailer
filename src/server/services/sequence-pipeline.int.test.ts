import { describe, it, expect, beforeEach } from "vitest";
import prisma from "../db.js";
import { buildReview } from "./campaign-service.js";
import { onStepSent, initializeRecipientStates } from "./sequence-service.js";

describe("Stage 1 — End-to-End 6-Step Sequence Pipeline (PostgreSQL Integration)", () => {
  beforeEach(async () => {
    await prisma.sendEvent.deleteMany({});
    await prisma.send.deleteMany({});
    await prisma.campaignRecipientState.deleteMany({});
    await prisma.campaignRecipientScreening.deleteMany({});
    await prisma.campaignSequenceStep.deleteMany({});
    await prisma.campaignTemplate.deleteMany({});
    await prisma.campaignRule.deleteMany({});
    await prisma.campaignRecipientOverride.deleteMany({});
    await prisma.campaign.deleteMany({});
    await prisma.listMembership.deleteMany({});
    await prisma.contactList.deleteMany({});
    await prisma.contact.deleteMany({});
    await prisma.suppressionEntry.deleteMany({});
    await prisma.template.deleteMany({});
  });

  async function seedSixStepFixture() {
    const user = await prisma.user.upsert({
      where: { email: "seq-owner@focusrealm.test" },
      update: {},
      create: {
        email: "seq-owner@focusrealm.test",
        name: "Ria Tester",
        role: "FOUNDER",
        passwordHash: "not-used",
        status: "ACTIVE",
      },
    });

    const templates = [];
    for (let i = 1; i <= 6; i++) {
      const t = await prisma.template.create({
        data: {
          name: `Inbound - Ria - Test - ${i}`,
          subject: i === 1 ? "Initial hotel story idea" : `Partner hiring note ${i}`,
          bodyHtml: `<p>Hi {{firstName|there}}, this is step ${i - 1} (template ${i}).</p>`,
          bodyText: `Hi {{firstName|there}}, this is step ${i - 1} (template ${i}).`,
          version: i,
          createdById: user.id,
        },
      });
      templates.push(t);
    }

    const list = await prisma.contactList.create({
      data: { name: "6-Step Test List", createdById: user.id },
    });

    const contact = await prisma.contact.create({
      data: {
        email: "gm@seaside-test.com",
        firstName: "Asha",
        company: "Seaside Hotel",
        emailVerificationStatus: "VALID",
        emailVerifiedAt: new Date(),
      },
    });

    await prisma.listMembership.create({
      data: { contactId: contact.id, contactListId: list.id },
    });

    // Reproduce Dec 23 misconfiguration: Template 6 marked isFallback=true & campaign.templateId = Template 6
    const campaign = await prisma.campaign.create({
      data: {
        name: "Dec 23 6-Step E2E",
        status: "DRAFT",
        outreachType: "PRESS_MEDIA",
        automationMode: "AUTOMATIC",
        templateId: templates[5]!.id,
        contactListId: list.id,
        fromName: "Ria Tester",
        fromEmail: "press@focusrealm.test",
        createdById: user.id,
        scheduleConfig: {
          timezone: "Asia/Kolkata",
          initialSendAt: "2026-12-24T04:30:00.000Z",
          endDate: null,
          steps: [1, 2, 3, 4, 5].map((stepIndex) => ({
            stepIndex,
            delayDays: 3,
            delayBusinessDaysOnly: true,
            preferredTime: "10:00",
            allowedDays: [1, 2, 3, 4, 5],
          })),
        },
        campaignTemplates: {
          create: templates.map((t, idx) => ({
            templateId: t.id,
            isFallback: idx === 5, // Template 6 isFallback=true!
            priority: idx === 5 ? 0 : idx + 1,
          })),
        },
        sequenceSteps: {
          create: templates.map((t, idx) => ({
            stepIndex: idx,
            purpose: idx === 0 ? "Initial Outreach" : `Follow-up ${idx}`,
            delayDays: idx === 0 ? 0 : 3,
            delayBusinessDaysOnly: true,
            subjectMode: idx === 0 ? "STANDALONE" : "THREADED",
            templateId: t.id,
          })),
        },
      },
    });

    return { user, templates, list, contact, campaign };
  }

  it("renders all 6 steps in buildReview, executes Steps 0..5 in exact order with exact templateIds, and stops after Step 5", async () => {
    const { templates, contact, campaign } = await seedSixStepFixture();

    // 1. Review must resolve Step 0 -> Template 1 (NOT Template 6!) and preview all 6 steps
    const work = await buildReview(campaign.id);
    expect(work.review.templateErrors).toHaveLength(0);
    expect(work.review.assignmentMode).toBe("SEQUENCE_ONLY");
    expect(work.ready).toHaveLength(1);
    expect(work.ready[0]!.templateId).toBe(templates[0]!.id);
    expect(work.ready[0]!.assignmentSource).toBe("SEQUENCE");

    const sample = work.review.sample[0]!;
    expect(sample.sequencePreviews).toHaveLength(6);
    for (let i = 0; i < 6; i++) {
      expect(sample.sequencePreviews![i]!.stepIndex).toBe(i);
      expect(sample.sequencePreviews![i]!.templateId).toBe(templates[i]!.id);
      expect(sample.sequencePreviews![i]!.html).toContain(`step ${i} (template ${i + 1})`);
    }
    // Step 1+ subjects must be threaded
    expect(sample.sequencePreviews![1]!.subject).toBe("Re: Initial hotel story idea");

    // 2. Simulate full 0 -> 1 -> 2 -> 3 -> 4 -> 5 execution through onStepSent()
    await initializeRecipientStates(campaign.id, [{ contactId: contact.id, email: contact.email }]);
    let currentSend = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Initial hotel story idea",
        html: "<p>Step 0</p>",
        text: "Step 0",
        status: "SENT",
        sentAt: new Date("2026-12-24T04:30:00.000Z"),
        messageId: `<step-0@focusrealm.test>`,
        templateId: templates[0]!.id,
        templateVersion: templates[0]!.version,
        stepIndex: 0,
      },
    });

    for (let step = 0; step < 5; step++) {
      await onStepSent(currentSend.id);
      const nextSend = await prisma.send.findFirst({
        where: { campaignId: campaign.id, email: contact.email, stepIndex: step + 1 },
      });
      expect(nextSend).not.toBeNull();
      expect(nextSend!.templateId).toBe(templates[step + 1]!.id);
      expect(nextSend!.templateVersion).toBe(templates[step + 1]!.version);
      expect(nextSend!.stepIndex).toBe(step + 1);
      expect(nextSend!.subject).toBe("Re: Initial hotel story idea");
      expect(nextSend!.scheduledFor!.getTime()).toBeGreaterThan(currentSend.sentAt!.getTime());

      // Mark sent to advance to next step
      currentSend = await prisma.send.update({
        where: { id: nextSend!.id },
        data: { status: "SENT", sentAt: nextSend!.scheduledFor! },
      });
    }

    // After Step 5 is sent, state must be COMPLETED and no Step 6 created
    await onStepSent(currentSend.id);
    const step6 = await prisma.send.findFirst({ where: { campaignId: campaign.id, stepIndex: 6 } });
    expect(step6).toBeNull();
    const state = await prisma.campaignRecipientState.findUnique({
      where: { campaignId_email: { campaignId: campaign.id, email: contact.email } },
    });
    expect(state?.state).toBe("COMPLETED");
  });

  it("blocks approval when sequence has a gap or missing Step 0", async () => {
    const { campaign } = await seedSixStepFixture();

    // Delete Step 2 to create a gap (0, 1, 3, 4, 5)
    await prisma.campaignSequenceStep.delete({
      where: { campaignId_stepIndex: { campaignId: campaign.id, stepIndex: 2 } },
    });
    const gapped = await buildReview(campaign.id);
    expect(gapped.review.templateErrors.some((e) => /gap|missing/i.test(e))).toBe(true);

    // Delete Step 0 to verify missing Step 0 is also caught
    await prisma.campaignSequenceStep.delete({
      where: { campaignId_stepIndex: { campaignId: campaign.id, stepIndex: 0 } },
    });
    const missing0 = await buildReview(campaign.id);
    expect(missing0.review.templateErrors.some((e) => /Missing Step 0/i.test(e))).toBe(true);
  });

  it("does not create follow-ups for recipients who replied, unsubscribed, or bounced", async () => {
    const { templates, contact, campaign } = await seedSixStepFixture();
    await initializeRecipientStates(campaign.id, [{ contactId: contact.id, email: contact.email }]);
    const s0 = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Intro",
        html: "<p>Hi</p>",
        text: "Hi",
        status: "SENT",
        sentAt: new Date(),
        messageId: `<term-stop@focusrealm.test>`,
        templateId: templates[0]!.id,
        templateVersion: 1,
        stepIndex: 0,
      },
    });

    for (const terminalState of ["REPLY_RECEIVED", "SUPPRESSED", "BOUNCED"] as const) {
      await prisma.campaignRecipientState.update({
        where: { campaignId_email: { campaignId: campaign.id, email: contact.email } },
        data: { state: terminalState },
      });
      await onStepSent(s0.id);
      const createdFollowUps = await prisma.send.count({
        where: { campaignId: campaign.id, stepIndex: { gt: 0 } },
      });
      expect(createdFollowUps).toBe(0);
    }
  });
});

import { describe, it, expect, beforeEach } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import prisma from "../db.js";
import { publicRouter } from "../routes/public.js";
import { unsubscribeToken } from "./unsubscribe.js";
import { onStepSent, stopSequenceForRecipient } from "./sequence-service.js";
import { acquireEmailAndRecipientLocks, acquireSuppressionLock } from "../lib/recipient-lock.js";

async function postUnsubscribe(app: express.Express, token: string, oneClick = false): Promise<Response> {
  const server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  try {
    return await fetch(`http://127.0.0.1:${port}/u/${token}`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(oneClick ? { "list-unsubscribe": "One-Click" } : {}),
      },
      body: oneClick ? "List-Unsubscribe=One-Click" : "",
    });
  } finally {
    server.close();
  }
}

describe("P0 #1 — Suppression, Screening Exclusion & Unsubscribe Concurrency (PostgreSQL 16)", () => {
  const app = express();
  app.use(publicRouter);

  beforeEach(async () => {
    await prisma.conversationMessage.deleteMany({});
    await prisma.conversation.deleteMany({});
    await prisma.sendEvent.deleteMany({});
    await prisma.send.deleteMany({});
    await prisma.campaignRecipientScreening.deleteMany({});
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

  async function seedFixture() {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const user = await prisma.user.upsert({
      where: { email: "p0-unsub@focusrealm.test" },
      update: {},
      create: {
        email: "p0-unsub@focusrealm.test",
        name: "Unsub Tester",
        role: "FOUNDER",
        passwordHash: "not-used",
        status: "ACTIVE",
      },
    });
    const t0 = await prisma.template.create({
      data: { name: `P0 T0 ${suffix}`, subject: "Init", bodyHtml: "<p>Init</p>", bodyText: "Init", createdById: user.id },
    });
    const t1 = await prisma.template.create({
      data: { name: `P0 T1 ${suffix}`, subject: "FU1", bodyHtml: "<p>FU1</p>", bodyText: "FU1", createdById: user.id },
    });
    const list = await prisma.contactList.create({ data: { name: `P0 List ${suffix}`, createdById: user.id } });
    const contactA = await prisma.contact.create({
      data: { email: "target@hotel-p0.com", firstName: "Target", emailVerificationStatus: "VALID", emailVerifiedAt: new Date() },
    });
    const contactB = await prisma.contact.create({
      data: { email: "other@hotel-p0.com", firstName: "Other", emailVerificationStatus: "VALID", emailVerifiedAt: new Date() },
    });
    await prisma.listMembership.createMany({
      data: [
        { contactId: contactA.id, contactListId: list.id },
        { contactId: contactB.id, contactListId: list.id },
      ],
    });
    const campaign = await prisma.campaign.create({
      data: {
        name: `P0 Camp ${suffix}`,
        status: "SENDING",
        outreachType: "CUSTOMER_OUTREACH",
        automationMode: "AUTOMATIC",
        templateId: t0.id,
        contactListId: list.id,
        fromName: "FocusRealm",
        createdById: user.id,
        sequenceSteps: {
          create: [
            { stepIndex: 0, purpose: "Initial", delayDays: 0, delayBusinessDaysOnly: true, subjectMode: "STANDALONE", templateId: t0.id },
            { stepIndex: 1, purpose: "FU1", delayDays: 2, delayBusinessDaysOnly: true, subjectMode: "THREADED", templateId: t1.id },
          ],
        },
      },
    });
    return { user, t0, t1, campaign, contactA, contactB };
  }

  it("public POST /u/:token persists suppression, stops sequence, cancels pending & claimed follow-ups, is idempotent, and leaves other recipients untouched", async () => {
    const { campaign, contactA, contactB, t0, t1 } = await seedFixture();

    const s0A = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        subject: "Init A",
        html: "<p>Init A</p>",
        text: "Init A",
        messageId: `<p0-s0a-${Date.now()}@focusrealm.org>`,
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
        messageId: `<p0-fua-${Date.now()}@focusrealm.org>`,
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
        messageId: `<p0-fub-${Date.now()}@focusrealm.org>`,
        status: "PENDING",
        stepIndex: 1,
        scheduledFor: new Date("2026-12-24T10:00:00.000Z"),
        templateId: t1.id,
      },
    });
    await prisma.campaignRecipientState.createMany({
      data: [
        { campaignId: campaign.id, contactId: contactA.id, email: contactA.email, state: "FOLLOW_UP_SCHEDULED", currentStepIndex: 0, nextStepIndex: 1 },
        { campaignId: campaign.id, contactId: contactB.id, email: contactB.email, state: "FOLLOW_UP_SCHEDULED", currentStepIndex: 0, nextStepIndex: 1 },
      ],
    });

    const token = unsubscribeToken(s0A.id);
    // Double-POST to verify idempotency
    const res1 = await postUnsubscribe(app, token, true);
    const res2 = await postUnsubscribe(app, token, false);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);

    // Suppression persisted globally, single UNSUBSCRIBE event, SENT history preserved
    expect((await prisma.suppressionEntry.findUnique({ where: { email: contactA.email } }))?.reason).toBe("UNSUBSCRIBE");
    expect(await prisma.sendEvent.count({ where: { sendId: s0A.id, type: "UNSUBSCRIBE" } })).toBe(1);
    expect((await prisma.send.findUniqueOrThrow({ where: { id: s0A.id } })).status).toBe("SENT");

    // Target's follow-up cancelled and state SUPPRESSED
    expect((await prisma.send.findUniqueOrThrow({ where: { id: fuA.id } })).status).toBe("CANCELLED");
    expect((await prisma.campaignRecipientState.findUniqueOrThrow({
      where: { campaignId_email: { campaignId: campaign.id, email: contactA.email } },
    })).state).toBe("SUPPRESSED");

    // Other recipient completely unaffected
    expect((await prisma.send.findUniqueOrThrow({ where: { id: fuB.id } })).status).toBe("PENDING");
    expect((await prisma.campaignRecipientState.findUniqueOrThrow({
      where: { campaignId_email: { campaignId: campaign.id, email: contactB.email } },
    })).state).toBe("FOLLOW_UP_SCHEDULED");
  });

  it("serializes concurrent unsubscribe and onStepSent so no sendable follow-up survives", async () => {
    const { campaign, contactA, t0 } = await seedFixture();

    const s0A = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        subject: "Race Unsub Init",
        html: "<p>Init</p>",
        text: "Init",
        messageId: `<p0-race-s0-${Date.now()}@focusrealm.org>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-21T10:00:00.000Z"),
        templateId: t0.id,
      },
    });
    await prisma.campaignRecipientState.create({
      data: { campaignId: campaign.id, contactId: contactA.id, email: contactA.email, state: "INITIAL_SENT", currentStepIndex: 0 },
    });

    const token = unsubscribeToken(s0A.id);
    await Promise.all([
      onStepSent(s0A.id),
      postUnsubscribe(app, token, true),
    ]);

    const pendingFollowUps = await prisma.send.findMany({
      where: { campaignId: campaign.id, email: contactA.email, stepIndex: { gt: 0 }, status: "PENDING" },
    });
    expect(pendingFollowUps).toHaveLength(0);
    expect(await prisma.suppressionEntry.findUnique({ where: { email: contactA.email } })).not.toBeNull();
    expect((await prisma.campaignRecipientState.findUniqueOrThrow({
      where: { campaignId_email: { campaignId: campaign.id, email: contactA.email } },
    })).state).toBe("SUPPRESSED");

    // A later onStepSent call must NOT recreate a sendable follow-up
    await onStepSent(s0A.id);
    expect(await prisma.send.findMany({
      where: { campaignId: campaign.id, email: contactA.email, stepIndex: { gt: 0 }, status: "PENDING" },
    })).toHaveLength(0);
  });

  it("blocks dispatch-start gate under the canonical lock order when global suppression or screening EXCLUDE commits first", async () => {
    const { campaign, contactA, t1 } = await seedFixture();

    const claimed = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        subject: "FU1",
        html: "<p>FU1</p>",
        text: "FU1",
        messageId: `<p0-gate-fu1-${Date.now()}@focusrealm.org>`,
        status: "CLAIMED",
        attempts: 1,
        stepIndex: 1,
        scheduledFor: new Date("2026-12-24T10:00:00.000Z"),
        templateId: t1.id,
      },
    });
    await prisma.campaignRecipientScreening.create({
      data: {
        campaignId: campaign.id,
        email: contactA.email,
        severity: "CLEAR",
        category: "NONE",
        reason: "Clean recipient",
        evidenceHash: "ev-1",
        evidence: {},
        campaignPurpose: "CUSTOMER_OUTREACH",
        decision: "INCLUDE",
      },
    });

    const events: string[] = [];

    // Transaction A: global suppression write holding the global email suppression lock
    const suppressTx = prisma.$transaction(async (tx) => {
      await acquireSuppressionLock(tx, contactA.email);
      events.push("suppress-lock-acquired");
      await new Promise((r) => setTimeout(r, 120));
      await tx.suppressionEntry.upsert({
        where: { email: contactA.email },
        update: {},
        create: { email: contactA.email, reason: "MANUAL", source: "race-test" },
      });
      events.push("suppress-committing");
    });

    await new Promise((r) => setTimeout(r, 30));

    // Transaction B: dispatch-start gate acquiring suppression(email) -> recipient(campaignId, email)
    const dispatchGateTx = prisma.$transaction(async (tx) => {
      await acquireEmailAndRecipientLocks(tx, campaign.id, contactA.email);
      events.push("dispatch-gate-acquired");
      const sup = await tx.suppressionEntry.findUnique({ where: { email: contactA.email } });
      if (sup && (!sup.expiresAt || sup.expiresAt > new Date())) {
        await tx.send.updateMany({
          where: { id: claimed.id, status: "CLAIMED", attempts: 1 },
          data: { status: "SKIPPED", skipReason: "Suppressed before dispatch" },
        });
        events.push("dispatch-skipped-suppressed");
        return "suppressed";
      }
      return "proceed";
    });

    const [, gateResult] = await Promise.all([suppressTx, dispatchGateTx]);
    expect(gateResult).toBe("suppressed");
    expect(events).toEqual([
      "suppress-lock-acquired",
      "suppress-committing",
      "dispatch-gate-acquired",
      "dispatch-skipped-suppressed",
    ]);
    expect((await prisma.send.findUniqueOrThrow({ where: { id: claimed.id } })).status).toBe("SKIPPED");

    // Also verify screening EXCLUDE blocks dispatch-start when suppression is cleared
    await prisma.suppressionEntry.deleteMany({ where: { email: contactA.email } });
    await prisma.send.update({ where: { id: claimed.id }, data: { status: "CLAIMED", attempts: 2, skipReason: null } });
    await prisma.campaignRecipientScreening.update({
      where: { campaignId_email: { campaignId: campaign.id, email: contactA.email } },
      data: { decision: "EXCLUDE" },
    });

    const screenGateResult = await prisma.$transaction(async (tx) => {
      await acquireEmailAndRecipientLocks(tx, campaign.id, contactA.email);
      const scr = await tx.campaignRecipientScreening.findUnique({
        where: { campaignId_email: { campaignId: campaign.id, email: contactA.email } },
        select: { decision: true },
      });
      if (scr?.decision === "EXCLUDE") {
        await tx.send.updateMany({
          where: { id: claimed.id, status: "CLAIMED", attempts: 2 },
          data: { status: "SKIPPED", skipReason: "Excluded by recipient screening before dispatch" },
        });
        return "excluded";
      }
      return "proceed";
    });
    expect(screenGateResult).toBe("excluded");
    expect((await prisma.send.findUniqueOrThrow({ where: { id: claimed.id } })).status).toBe("SKIPPED");
  });

  it("cancels a CLAIMED follow-up when unsubscribe races with dispatch-start", async () => {
    const { campaign, contactA, t0, t1 } = await seedFixture();

    const s0A = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        subject: "Init",
        html: "<p>Init</p>",
        text: "Init",
        messageId: `<p0-claim-s0-${Date.now()}@focusrealm.org>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-21T10:00:00.000Z"),
        templateId: t0.id,
      },
    });
    const claimedFu = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contactA.id,
        email: contactA.email,
        subject: "FU1",
        html: "<p>FU1</p>",
        text: "FU1",
        messageId: `<p0-claim-fu1-${Date.now()}@focusrealm.org>`,
        status: "CLAIMED",
        attempts: 1,
        stepIndex: 1,
        scheduledFor: new Date("2026-12-24T10:00:00.000Z"),
        templateId: t1.id,
      },
    });

    await prisma.$transaction(async (tx) => {
      await acquireEmailAndRecipientLocks(tx, campaign.id, contactA.email);
      await tx.suppressionEntry.upsert({
        where: { email: contactA.email },
        update: {},
        create: { email: contactA.email, reason: "UNSUBSCRIBE", source: "unsubscribe-page", campaignId: campaign.id },
      });
      await stopSequenceForRecipient(campaign.id, contactA.email, "Recipient unsubscribed", "SUPPRESSED", tx);
    });

    expect((await prisma.send.findUniqueOrThrow({ where: { id: s0A.id } })).status).toBe("SENT");
    expect((await prisma.send.findUniqueOrThrow({ where: { id: claimedFu.id } })).status).toBe("CANCELLED");
  });
});

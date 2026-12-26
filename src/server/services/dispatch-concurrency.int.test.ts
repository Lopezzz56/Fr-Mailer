import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import prisma from "../db.js";
import { publicRouter } from "../routes/public.js";
import suppressionsRouter from "../routes/suppressions.js";
import { unsubscribeToken } from "./unsubscribe.js";
import { setTransport } from "./mailer.js";
import { encryptMailboxPassword } from "./personal-mailbox.js";
import { sendOneDetailed, recoverInterruptedSends, STALE_PRE_DISPATCH_MS, STALE_DISPATCH_STARTED_MS } from "./send-worker.js";
import { upsertComplianceSuppression } from "../lib/suppression.js";
import { acquireSuppressionLock } from "../lib/recipient-lock.js";
import { env } from "../config.js";
import * as inboxMonitor from "./inbox-monitor.js";
import { screenCampaignRecipients, applyScreeningDecisions } from "./recipient-screening.js";
import { stopSequenceForRecipient, stopAllPendingFollowUps, onStepSent } from "./sequence-service.js";
import { cancelCampaign, resolveUnknown } from "./campaign-service.js";
import { acquireEmailAndRecipientLocks } from "../lib/recipient-lock.js";
import { errorHandler } from "../middleware/error-handler.js";
import type { Request } from "express";

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function postUnsubscribe(app: express.Express, token: string): Promise<Response> {
  const server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  try {
    return await fetch(`http://127.0.0.1:${port}/u/${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "list-unsubscribe": "One-Click" },
      body: "List-Unsubscribe=One-Click",
    });
  } finally {
    server.close();
  }
}

describe("PR #6 Follow-up — Production-Path Dispatch, Screening & In-Flight Concurrency (PG 16)", () => {
  const publicApp = express();
  publicApp.use(publicRouter);

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.spyOn(inboxMonitor, "isInboxMonitoringSafe").mockResolvedValue({ safe: true });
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
    await prisma.outreachIdentity.deleteMany({});
    await prisma.mailboxAccess.deleteMany({});
    await prisma.mailboxAccount.deleteMany({});
  });

  async function seedProductionFixture() {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const user = await prisma.user.upsert({
      where: { email: `prod-race-${suffix}@focusrealm.test` },
      update: {},
      create: {
        email: `prod-race-${suffix}@focusrealm.test`,
        name: "Prod Race Tester",
        role: "FOUNDER",
        passwordHash: "not-used",
        status: "ACTIVE",
      },
    });
    const mailbox = await prisma.mailboxAccount.create({
      data: {
        email: `sender-${suffix}@focusrealm.test`,
        fromName: "Prod Sender",
        encryptedPassword: encryptMailboxPassword("fake-smtp-pass"),
        isActive: true,
        lastVerifiedAt: new Date(),
      },
    });
    await prisma.mailboxAccess.create({
      data: {
        mailboxId: mailbox.id,
        userId: user.id,
        senderName: user.name,
        status: "APPROVED",
        approvedById: user.id,
        approvedAt: new Date(),
      },
    });
    const identity = await prisma.outreachIdentity.create({
      data: {
        mailboxId: mailbox.id,
        userId: user.id,
        identityType: "PERSONAL",
        status: "APPROVED",
        fromName: "Prod Sender",
        approvedById: user.id,
        approvedAt: new Date(),
      },
    });
    const t0 = await prisma.template.create({
      data: { name: `DC T0 ${suffix}`, subject: "Init", bodyHtml: "<p>Init</p>", bodyText: "Init", createdById: user.id },
    });
    const t1 = await prisma.template.create({
      data: { name: `DC T1 ${suffix}`, subject: "FU1", bodyHtml: "<p>FU1</p>", bodyText: "FU1", createdById: user.id },
    });
    const t2 = await prisma.template.create({
      data: { name: `DC T2 ${suffix}`, subject: "FU2", bodyHtml: "<p>FU2</p>", bodyText: "FU2", createdById: user.id },
    });
    const list = await prisma.contactList.create({ data: { name: `DC List ${suffix}`, createdById: user.id } });
    const contact = await prisma.contact.create({
      data: { email: `lead-${suffix}@hotel-dc.com`, firstName: "Guest", emailVerificationStatus: "VALID", emailVerifiedAt: new Date() },
    });
    await prisma.listMembership.create({ data: { contactId: contact.id, contactListId: list.id } });

    const campaign = await prisma.campaign.create({
      data: {
        name: `DC Camp ${suffix}`,
        status: "SENDING",
        outreachType: "CUSTOMER_OUTREACH",
        automationMode: "AUTOMATIC",
        templateId: t0.id,
        contactListId: list.id,
        fromName: "Prod Sender",
        fromEmail: mailbox.email,
        mailboxId: mailbox.id,
        createdById: user.id,
        outreachIdentityId: identity.id,
        sequenceSteps: {
          create: [
            { stepIndex: 0, purpose: "Initial", delayDays: 0, delayBusinessDaysOnly: true, subjectMode: "STANDALONE", templateId: t0.id },
            { stepIndex: 1, purpose: "FU1", delayDays: 2, delayBusinessDaysOnly: true, subjectMode: "THREADED", templateId: t1.id },
            { stepIndex: 2, purpose: "FU2", delayDays: 3, delayBusinessDaysOnly: true, subjectMode: "THREADED", templateId: t2.id },
          ],
        },
      },
    });

    const req = {
      user: { id: user.id, email: user.email, name: user.name, role: "FOUNDER", status: "ACTIVE" },
      headers: {},
      ip: "127.0.0.1",
    } as unknown as Request;

    return { user, mailbox, identity, t0, t1, t2, list, contact, campaign, req };
  }

  it("Critical 3: in-flight send records SENT + sentAt when unsubscribe occurs mid-SMTP, and blocks subsequent follow-up step", async () => {
    const { mailbox, contact, campaign, t0, t1 } = await seedProductionFixture();

    const s0 = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Init",
        html: "<p>Init</p>",
        text: "Init",
        messageId: `<dc-s0-${Date.now()}@focusrealm.test>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-21T10:00:00.000Z"),
        templateId: t0.id,
        mailboxId: mailbox.id,
      },
    });
    const fu1 = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Re: Init",
        html: "<p>FU1</p>",
        text: "FU1",
        messageId: `<dc-fu1-${Date.now()}@focusrealm.test>`,
        status: "PENDING",
        stepIndex: 1,
        approvedAt: new Date(Date.now() - 60_000),
        scheduledFor: new Date(Date.now() - 60_000),
        templateId: t1.id,
        mailboxId: mailbox.id,
        sentByUserId: campaign.createdById,
      },
    });
    await prisma.campaignRecipientState.create({
      data: { campaignId: campaign.id, contactId: contact.id, email: contact.email, state: "FOLLOW_UP_SCHEDULED", currentStepIndex: 0, nextStepIndex: 1 },
    });

    const smtpEntered = createDeferred();
    const allowSmtpFinish = createDeferred();
    let smtpCalls = 0;

    setTransport({
      async send() {
        smtpCalls++;
        smtpEntered.resolve();
        await allowSmtpFinish.promise;
        return { accepted: [contact.email], rejected: [], response: "250 OK" };
      },
      async verify() {},
    } as any);

    const prevImap = env.IMAP_POLL_ENABLED;
    (env as any).IMAP_POLL_ENABLED = true;
    try {
      const dispatchPromise = sendOneDetailed({
        id: campaign.id,
        fromName: campaign.fromName,
        fromEmail: campaign.fromEmail,
        replyTo: null,
        mailboxId: mailbox.id,
        createdById: campaign.createdById,
      });

      // Wait until sendOneDetailed has COMMITTED dispatchStartedAt and entered SMTP
      const raceOutcome = await Promise.race([
        smtpEntered.promise.then(() => "entered" as const),
        dispatchPromise.then((res) => `early:${res}` as const),
      ]);
      expect(raceOutcome).toBe("entered");
      const midFlight = await prisma.send.findUniqueOrThrow({ where: { id: fu1.id } });
      expect(midFlight.status).toBe("CLAIMED");
      expect(midFlight.dispatchStartedAt).not.toBeNull();

      // Recipient unsubscribes WHILE SMTP is paused in flight
      const unsubRes = await postUnsubscribe(publicApp, unsubscribeToken(s0.id));
      expect(unsubRes.status).toBe(200);

      // Mid-flight send MUST remain CLAIMED (not prematurely overwritten to CANCELLED)
      const afterUnsub = await prisma.send.findUniqueOrThrow({ where: { id: fu1.id } });
      expect(afterUnsub.status).toBe("CLAIMED");
      expect(afterUnsub.dispatchStartedAt).not.toBeNull();

      // Now SMTP accepts the in-flight email
      allowSmtpFinish.resolve();
      const result = await dispatchPromise;
      expect(result).toBe("sent");
      expect(smtpCalls).toBe(1);

      // Send outcome MUST be recorded as SENT with sentAt
      const finalFu1 = await prisma.send.findUniqueOrThrow({ where: { id: fu1.id } });
      expect(finalFu1.status).toBe("SENT");
      expect(finalFu1.sentAt).not.toBeNull();

      // Suppression persisted and recipient state is SUPPRESSED; NO Step 2 follow-up created!
      expect(await prisma.suppressionEntry.findUnique({ where: { email: contact.email } })).not.toBeNull();
      expect((await prisma.campaignRecipientState.findUniqueOrThrow({
        where: { campaignId_email: { campaignId: campaign.id, email: contact.email } },
      })).state).toBe("SUPPRESSED");
      expect(await prisma.send.count({ where: { campaignId: campaign.id, email: contact.email, stepIndex: 2 } })).toBe(0);
    } finally {
      (env as any).IMAP_POLL_ENABLED = prevImap;
      allowSmtpFinish.resolve();
    }
  });

  it("Critical 1 & 2: EXCLUDE survives concurrent rescreen, and non-acknowledged PREVIOUSLY_REPLIED blocks sendOneDetailed", async () => {
    const { mailbox, contact, campaign, t0, list, req } = await seedProductionFixture();

    // Seed prior reply in ANOTHER campaign so contact is PREVIOUSLY_REPLIED (default-excluded WARN)
    const otherCamp = await prisma.campaign.create({
      data: {
        name: `Other ${Date.now()}`,
        status: "COMPLETED",
        outreachType: "CUSTOMER_OUTREACH",
        templateId: t0.id,
        contactListId: list.id,
        fromName: "Other",
      },
    });
    await prisma.send.create({
      data: {
        campaignId: otherCamp.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Prior",
        html: "<p>Prior</p>",
        text: "Prior",
        messageId: `<dc-prior-${Date.now()}@focusrealm.test>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-10T10:00:00.000Z"),
        repliedAt: new Date("2026-12-11T10:00:00.000Z"),
        templateId: t0.id,
      },
    });

    await screenCampaignRecipients(campaign.id);

    // Concurrent rescreen vs EXCLUDE decision — EXCLUDE must survive!
    await Promise.all([
      screenCampaignRecipients(campaign.id),
      applyScreeningDecisions(req, campaign.id, { emails: [contact.email], decision: "EXCLUDE" }),
    ]);

    const afterRace = await prisma.campaignRecipientScreening.findUniqueOrThrow({
      where: { campaignId_email: { campaignId: campaign.id, email: contact.email } },
    });
    expect(afterRace.decision).toBe("EXCLUDE");

    // Critical 2: Change decision from EXCLUDE to INCLUDE (NOT ACKNOWLEDGE) -> sendOneDetailed MUST block SMTP!
    await prisma.campaignRecipientScreening.update({
      where: { id: afterRace.id },
      data: { decision: "INCLUDE" },
    });

    const pending = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Init",
        html: "<p>Init</p>",
        text: "Init",
        messageId: `<dc-ack-${Date.now()}@focusrealm.test>`,
        status: "PENDING",
        stepIndex: 0,
        approvedAt: new Date(Date.now() - 60_000),
        scheduledFor: new Date(Date.now() - 60_000),
        templateId: t0.id,
        mailboxId: mailbox.id,
        sentByUserId: campaign.createdById,
      },
    });

    let smtpCalls = 0;
    setTransport({
      async send() {
        smtpCalls++;
        return { accepted: [contact.email], rejected: [], response: "250 OK" };
      },
      async verify() {},
    } as any);

    const outcome = await sendOneDetailed({
      id: campaign.id,
      fromName: campaign.fromName,
      fromEmail: campaign.fromEmail,
      replyTo: null,
      mailboxId: mailbox.id,
      createdById: campaign.createdById,
    });

    // Send-worker returns "failed" or "skipped" when screening blocks; SMTP MUST NOT be called.
    expect(["failed", "skipped"]).toContain(outcome);
    expect(smtpCalls).toBe(0);
    expect((await prisma.send.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe("SKIPPED");
  });

  it("High 4 & 5: reply-unsubscribe lock order and manual stop serialize with onStepSent without deadlock", async () => {
    const { campaign, contact, t0, t1 } = await seedProductionFixture();
    const s0 = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Init",
        html: "<p>Init</p>",
        text: "Init",
        messageId: `<dc-dl-${Date.now()}@focusrealm.test>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-21T10:00:00.000Z"),
        templateId: t0.id,
      },
    });
    await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "FU1",
        html: "<p>FU1</p>",
        text: "FU1",
        messageId: `<dc-dl-fu1-${Date.now()}@focusrealm.test>`,
        status: "PENDING",
        stepIndex: 1,
        scheduledFor: new Date("2026-12-24T10:00:00.000Z"),
        templateId: t1.id,
      },
    });

    // Run reply-unsubscribe transaction, manual stop, and onStepSent concurrently — zero deadlocks!
    await Promise.all([
      prisma.$transaction(async (tx) => {
        await acquireEmailAndRecipientLocks(tx, campaign.id, contact.email);
        await tx.suppressionEntry.upsert({
          where: { email: contact.email },
          update: {},
          create: { email: contact.email, reason: "UNSUBSCRIBE", source: "reply-unsubscribe", campaignId: campaign.id },
        });
        await stopSequenceForRecipient(campaign.id, contact.email, "Unsubscribe in reply", "SUPPRESSED", tx);
      }),
      stopSequenceForRecipient(campaign.id, contact.email, "Manual stop", "CANCELLED"),
      onStepSent(s0.id),
    ]);

    expect(await prisma.send.count({
      where: { campaignId: campaign.id, email: contact.email, stepIndex: { gt: 0 }, status: "PENDING" },
    })).toBe(0);
    expect(await prisma.suppressionEntry.findUnique({ where: { email: contact.email } })).not.toBeNull();
  });

  it("Additional finding: DELETE /api/suppressions/:id protects compliance suppressions unless confirmReenable=true", async () => {
    const { user } = await seedProductionFixture();
    const entry = await prisma.suppressionEntry.create({
      data: { email: "optout@hotel-dc.com", reason: "UNSUBSCRIBE", source: "unsubscribe-page" },
    });

    const api = express();
    api.use((req, _res, next) => {
      (req as any).user = { id: user.id, email: user.email, name: user.name, role: "FOUNDER", status: "ACTIVE" };
      next();
    });
    api.use("/api/suppressions", suppressionsRouter);
    api.use(errorHandler);

    const server = api.listen(0);
    const { port } = server.address() as AddressInfo;
    try {
      const blocked = await fetch(`http://127.0.0.1:${port}/api/suppressions/${entry.id}`, { method: "DELETE" });
      expect(blocked.status).toBe(409);
      expect(await prisma.suppressionEntry.findUnique({ where: { id: entry.id } })).not.toBeNull();

      const allowed = await fetch(`http://127.0.0.1:${port}/api/suppressions/${entry.id}?confirmReenable=true`, { method: "DELETE" });
      expect(allowed.status).toBe(200);
      expect(await prisma.suppressionEntry.findUnique({ where: { id: entry.id } })).toBeNull();
    } finally {
      server.close();
    }
  });

  it("P0: screenCampaignRecipients preserves concurrent ACKNOWLEDGE, OVERRIDE, and EXCLUDE decisions", async () => {
    const { contact, campaign, t0, list, req } = await seedProductionFixture();
    const otherCamp = await prisma.campaign.create({
      data: {
        name: `Pres Other ${Date.now()}`,
        status: "COMPLETED",
        outreachType: "CUSTOMER_OUTREACH",
        templateId: t0.id,
        contactListId: list.id,
        fromName: "Other",
      },
    });
    await prisma.send.create({
      data: {
        campaignId: otherCamp.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Prior",
        html: "<p>Prior</p>",
        text: "Prior",
        messageId: `<dc-pres-p-${Date.now()}@focusrealm.test>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-10T10:00:00.000Z"),
        repliedAt: new Date("2026-12-11T10:00:00.000Z"),
        templateId: t0.id,
      },
    });

    await screenCampaignRecipients(campaign.id);

    await Promise.all([
      screenCampaignRecipients(campaign.id),
      applyScreeningDecisions(req, campaign.id, { emails: [contact.email], decision: "ACKNOWLEDGE" }),
    ]);
    const afterAck = await prisma.campaignRecipientScreening.findUniqueOrThrow({
      where: { campaignId_email: { campaignId: campaign.id, email: contact.email } },
    });
    expect(afterAck.decision).toBe("ACKNOWLEDGE");
    expect(afterAck.stale).toBe(false);

    await Promise.all([
      screenCampaignRecipients(campaign.id),
      applyScreeningDecisions(req, campaign.id, { emails: [contact.email], decision: "OVERRIDE", reason: "Approved by Founder" }),
    ]);
    const afterOvr = await prisma.campaignRecipientScreening.findUniqueOrThrow({
      where: { campaignId_email: { campaignId: campaign.id, email: contact.email } },
    });
    expect(afterOvr.decision).toBe("OVERRIDE");

    await Promise.all([
      screenCampaignRecipients(campaign.id),
      applyScreeningDecisions(req, campaign.id, { emails: [contact.email], decision: "EXCLUDE" }),
    ]);
    const afterExcl = await prisma.campaignRecipientScreening.findUniqueOrThrow({
      where: { campaignId_email: { campaignId: campaign.id, email: contact.email } },
    });
    expect(afterExcl.decision).toBe("EXCLUDE");
  });

  it("P0: recoverInterruptedSends uses separate cutoffs for pre-dispatch vs dispatch-started CLAIMED rows and retry clears dispatchStartedAt", async () => {
    const { contact, campaign, t0, req } = await seedProductionFixture();
    const now = Date.now();
    const oldTime = new Date(now - 20 * 60_000);
    const recentTime = new Date(now - 10_000);

    const activeInFlight = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Active",
        html: "<p>Active</p>",
        text: "Active",
        messageId: `<dc-rec-1-${now}@focusrealm.test>`,
        status: "CLAIMED",
        claimedAt: oldTime,
        dispatchStartedAt: recentTime,
        stepIndex: 0,
        templateId: t0.id,
      },
    });
    const staleInFlight = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: `stale-${now}@hotel-dc.com`,
        subject: "Stale",
        html: "<p>Stale</p>",
        text: "Stale",
        messageId: `<dc-rec-2-${now}@focusrealm.test>`,
        status: "CLAIMED",
        claimedAt: oldTime,
        dispatchStartedAt: oldTime,
        stepIndex: 0,
        templateId: t0.id,
      },
    });
    const freshClaim = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: `fresh-${now}@hotel-dc.com`,
        subject: "Fresh",
        html: "<p>Fresh</p>",
        text: "Fresh",
        messageId: `<dc-rec-3-${now}@focusrealm.test>`,
        status: "CLAIMED",
        claimedAt: recentTime,
        dispatchStartedAt: null,
        stepIndex: 0,
        templateId: t0.id,
      },
    });

    const recovered = await recoverInterruptedSends(5 * 60_000, 5 * 60_000);
    expect(recovered).toBe(1);
    expect((await prisma.send.findUniqueOrThrow({ where: { id: activeInFlight.id } })).status).toBe("CLAIMED");
    expect((await prisma.send.findUniqueOrThrow({ where: { id: staleInFlight.id } })).status).toBe("UNKNOWN");
    expect((await prisma.send.findUniqueOrThrow({ where: { id: freshClaim.id } })).status).toBe("CLAIMED");

    await resolveUnknown(req, campaign.id, staleInFlight.id, "retry");
    const retried = await prisma.send.findUniqueOrThrow({ where: { id: staleInFlight.id } });
    expect(retried.status).toBe("PENDING");
    expect(retried.dispatchStartedAt).toBeNull();
  });

  it("P1: stopAllPendingFollowUps preserves in-flight dispatchStartedAt send and stops subsequent steps", async () => {
    const { mailbox, contact, campaign, t0, t1 } = await seedProductionFixture();
    await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Init",
        html: "<p>Init</p>",
        text: "Init",
        messageId: `<dc-sa-s0-${Date.now()}@focusrealm.test>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-21T10:00:00.000Z"),
        templateId: t0.id,
        mailboxId: mailbox.id,
      },
    });
    const fu1 = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Re: Init",
        html: "<p>FU1</p>",
        text: "FU1",
        messageId: `<dc-sa-fu1-${Date.now()}@focusrealm.test>`,
        status: "PENDING",
        stepIndex: 1,
        approvedAt: new Date(Date.now() - 60_000),
        scheduledFor: new Date(Date.now() - 60_000),
        templateId: t1.id,
        mailboxId: mailbox.id,
        sentByUserId: campaign.createdById,
      },
    });
    await prisma.campaignRecipientState.create({
      data: { campaignId: campaign.id, contactId: contact.id, email: contact.email, state: "FOLLOW_UP_SCHEDULED", currentStepIndex: 0, nextStepIndex: 1 },
    });

    const smtpEntered = createDeferred();
    const allowSmtpFinish = createDeferred();
    setTransport({
      async send() {
        smtpEntered.resolve();
        await allowSmtpFinish.promise;
        return { accepted: [contact.email], rejected: [], response: "250 OK" };
      },
      async verify() {},
    } as any);

    const prevImap = env.IMAP_POLL_ENABLED;
    (env as any).IMAP_POLL_ENABLED = true;
    try {
      const dispatchPromise = sendOneDetailed({
        id: campaign.id,
        fromName: campaign.fromName,
        fromEmail: campaign.fromEmail,
        replyTo: null,
        mailboxId: mailbox.id,
        createdById: campaign.createdById,
      });

      await smtpEntered.promise;
      await stopAllPendingFollowUps(campaign.id, "Stop all during SMTP");

      expect((await prisma.send.findUniqueOrThrow({ where: { id: fu1.id } })).status).toBe("CLAIMED");

      allowSmtpFinish.resolve();
      expect(await dispatchPromise).toBe("sent");

      expect((await prisma.send.findUniqueOrThrow({ where: { id: fu1.id } })).status).toBe("SENT");
      expect(await prisma.send.count({ where: { campaignId: campaign.id, email: contact.email, stepIndex: 2 } })).toBe(0);
    } finally {
      (env as any).IMAP_POLL_ENABLED = prevImap;
      allowSmtpFinish.resolve();
    }
  });

  it("P1: cancelCampaign prevents concurrent onStepSent from creating PENDING follow-ups", async () => {
    const { contact, campaign, t0, req } = await seedProductionFixture();
    const s0 = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Init",
        html: "<p>Init</p>",
        text: "Init",
        messageId: `<dc-can-s0-${Date.now()}@focusrealm.test>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-21T10:00:00.000Z"),
        templateId: t0.id,
      },
    });
    await prisma.campaignRecipientState.create({
      data: { campaignId: campaign.id, contactId: contact.id, email: contact.email, state: "INITIAL_SENT", currentStepIndex: 0 },
    });

    await Promise.all([
      cancelCampaign(req, campaign.id),
      onStepSent(s0.id),
    ]);

    expect((await prisma.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status).toBe("CANCELLED");
    expect(await prisma.send.count({ where: { campaignId: campaign.id, status: "PENDING" } })).toBe(0);
  });

  it("P0: public unsubscribe upgrades MANUAL -> UNSUBSCRIBE (preserving history), never downgrades HARD_BOUNCE/SPAM_COMPLAINT, and protects upgraded row from unconfirmed delete", async () => {
    const { user, campaign, contact, t0 } = await seedProductionFixture();

    await prisma.suppressionEntry.create({
      data: {
        email: contact.email,
        reason: "MANUAL",
        source: "manual:admin",
        metadata: { note: "Temporary hold" },
      },
    });
    const s0 = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Init",
        html: "<p>Init</p>",
        text: "Init",
        messageId: `<dc-upg-s0-${Date.now()}@focusrealm.test>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-21T10:00:00.000Z"),
        templateId: t0.id,
      },
    });

    // Public unsubscribe upgrades MANUAL -> UNSUBSCRIBE
    const unsubRes = await postUnsubscribe(publicApp, unsubscribeToken(s0.id));
    expect(unsubRes.status).toBe(200);
    const upgraded = await prisma.suppressionEntry.findUniqueOrThrow({ where: { email: contact.email } });
    expect(upgraded.reason).toBe("UNSUBSCRIBE");
    expect((upgraded.metadata as any).previousSuppression?.reason).toBe("MANUAL");
    expect((upgraded.metadata as any).note).toBe("Temporary hold");

    // Founder delete without ?confirmReenable=true MUST return 409
    const api = express();
    api.use((req, _res, next) => {
      (req as any).user = { id: user.id, email: user.email, name: user.name, role: "FOUNDER", status: "ACTIVE" };
      next();
    });
    api.use("/api/suppressions", suppressionsRouter);
    api.use(errorHandler);
    const server = api.listen(0);
    const { port } = server.address() as AddressInfo;
    try {
      const blocked = await fetch(`http://127.0.0.1:${port}/api/suppressions/${upgraded.id}`, { method: "DELETE" });
      expect(blocked.status).toBe(409);
    } finally {
      server.close();
    }

    // HARD_BOUNCE / SPAM_COMPLAINT MUST NOT be downgraded to UNSUBSCRIBE
    await prisma.$transaction(async (tx) => {
      await acquireSuppressionLock(tx, contact.email);
      await upsertComplianceSuppression(tx, {
        email: contact.email,
        reason: "HARD_BOUNCE",
        source: "bounce-report",
        campaignId: campaign.id,
      });
      await upsertComplianceSuppression(tx, {
        email: contact.email,
        reason: "UNSUBSCRIBE",
        source: "reply-unsubscribe",
        campaignId: campaign.id,
      });
    });
    expect((await prisma.suppressionEntry.findUniqueOrThrow({ where: { email: contact.email } })).reason).toBe("HARD_BOUNCE");

    const spamEmail = `spam-${Date.now()}@hotel-dc.com`;
    await prisma.suppressionEntry.create({
      data: { email: spamEmail, reason: "SPAM_COMPLAINT", source: "complaint" },
    });
    await prisma.$transaction(async (tx) => {
      await acquireSuppressionLock(tx, spamEmail);
      await upsertComplianceSuppression(tx, { email: spamEmail, reason: "UNSUBSCRIBE", source: "reply-unsubscribe" });
    });
    expect((await prisma.suppressionEntry.findUniqueOrThrow({ where: { email: spamEmail } })).reason).toBe("SPAM_COMPLAINT");
  });

  it("P0: boot recovery (olderThanMs=0 and explicit stale cutoffs) does NOT mark an active in-flight SMTP send UNKNOWN", async () => {
    const { mailbox, contact, campaign, t0 } = await seedProductionFixture();
    const s0 = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Init",
        html: "<p>Init</p>",
        text: "Init",
        messageId: `<dc-boot-s0-${Date.now()}@focusrealm.test>`,
        status: "PENDING",
        stepIndex: 0,
        approvedAt: new Date(Date.now() - 60_000),
        scheduledFor: new Date(Date.now() - 60_000),
        templateId: t0.id,
        mailboxId: mailbox.id,
        sentByUserId: campaign.createdById,
      },
    });

    const smtpEntered = createDeferred();
    const allowSmtpFinish = createDeferred();
    setTransport({
      async send() {
        smtpEntered.resolve();
        await allowSmtpFinish.promise;
        return { accepted: [contact.email], rejected: [], response: "250 OK" };
      },
      async verify() {},
    } as any);

    const dispatchPromise = sendOneDetailed({
      id: campaign.id,
      fromName: campaign.fromName,
      fromEmail: campaign.fromEmail,
      replyTo: null,
      mailboxId: mailbox.id,
      createdById: campaign.createdById,
    });

    await smtpEntered.promise;

    // Simulate another worker instance booting while SMTP is actively in flight!
    expect(await recoverInterruptedSends(0)).toBe(0);
    expect(await recoverInterruptedSends(STALE_PRE_DISPATCH_MS, STALE_DISPATCH_STARTED_MS)).toBe(0);
    expect((await prisma.send.findUniqueOrThrow({ where: { id: s0.id } })).status).toBe("CLAIMED");

    allowSmtpFinish.resolve();
    expect(await dispatchPromise).toBe("sent");
    expect((await prisma.send.findUniqueOrThrow({ where: { id: s0.id } })).status).toBe("SENT");
  });

  it("P1/P2: advisory lock releases on rollback, and SMTP not_sent clears dispatchStartedAt", async () => {
    const { mailbox, contact, campaign, t0 } = await seedProductionFixture();

    // Rollback must release advisory lock so the next transaction acquires it immediately
    await expect(
      prisma.$transaction(async (tx) => {
        await acquireSuppressionLock(tx, contact.email);
        throw new Error("intentional rollback");
      })
    ).rejects.toThrow("intentional rollback");

    const acquiredAfterRollback = await prisma.$transaction(async (tx) => {
      await acquireSuppressionLock(tx, contact.email);
      return true;
    });
    expect(acquiredAfterRollback).toBe(true);

    // SMTP not_sent (connection refused) requeues to PENDING with dispatchStartedAt cleared
    const s0 = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "ConnErr",
        html: "<p>ConnErr</p>",
        text: "ConnErr",
        messageId: `<dc-ns-${Date.now()}@focusrealm.test>`,
        status: "PENDING",
        stepIndex: 0,
        approvedAt: new Date(Date.now() - 60_000),
        scheduledFor: new Date(Date.now() - 60_000),
        templateId: t0.id,
        mailboxId: mailbox.id,
        sentByUserId: campaign.createdById,
      },
    });
    setTransport({
      async send() {
        const err: any = new Error("connect ECONNREFUSED 127.0.0.1:587");
        err.code = "ECONNREFUSED";
        throw err;
      },
      async verify() {},
    } as any);

    const outcome = await sendOneDetailed({
      id: campaign.id,
      fromName: campaign.fromName,
      fromEmail: campaign.fromEmail,
      replyTo: null,
      mailboxId: mailbox.id,
      createdById: campaign.createdById,
    });
    expect(outcome).toBe("failed");
    const requeued = await prisma.send.findUniqueOrThrow({ where: { id: s0.id } });
    expect(requeued.status).toBe("PENDING");
    expect(requeued.dispatchStartedAt).toBeNull();
  });

  it("re-creates global UNSUBSCRIBE suppression when original unsubscribe link is submitted again after Founder re-enable, preserving historical timestamp and idempotency", async () => {
    const { user, mailbox, contact, campaign, t0 } = await seedProductionFixture();

    const s0 = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Init",
        html: "<p>Init</p>",
        text: "Init",
        messageId: `<dc-reen-${Date.now()}@focusrealm.test>`,
        status: "SENT",
        stepIndex: 0,
        sentAt: new Date("2026-12-21T10:00:00.000Z"),
        templateId: t0.id,
        mailboxId: mailbox.id,
      },
    });
    const token = unsubscribeToken(s0.id);

    // 1. Initial unsubscribe creates suppression + UNSUBSCRIBE SendEvent + AuditLog
    expect((await postUnsubscribe(publicApp, token)).status).toBe(200);
    const firstSendState = await prisma.send.findUniqueOrThrow({ where: { id: s0.id } });
    expect(firstSendState.unsubscribedAt).not.toBeNull();
    const firstUnsubAt = firstSendState.unsubscribedAt!.toISOString();
    const sup1 = await prisma.suppressionEntry.findUniqueOrThrow({ where: { email: contact.email } });
    expect(sup1.reason).toBe("UNSUBSCRIBE");

    // 2. Founder explicitly re-enables address
    const api = express();
    api.use((req, _res, next) => {
      (req as any).user = { id: user.id, email: user.email, name: user.name, role: "FOUNDER", status: "ACTIVE" };
      next();
    });
    api.use("/api/suppressions", suppressionsRouter);
    api.use(errorHandler);
    const server = api.listen(0);
    const { port } = server.address() as AddressInfo;
    try {
      const delRes = await fetch(`http://127.0.0.1:${port}/api/suppressions/${sup1.id}?confirmReenable=true`, { method: "DELETE" });
      expect(delRes.status).toBe(200);
    } finally {
      server.close();
    }
    expect(await prisma.suppressionEntry.findUnique({ where: { email: contact.email } })).toBeNull();

    // 3. Recipient submits original unsubscribe token again (twice for idempotency)
    expect((await postUnsubscribe(publicApp, token)).status).toBe(200);
    expect((await postUnsubscribe(publicApp, token)).status).toBe(200);

    // 4. Global UNSUBSCRIBE suppression recreated, historical timestamp preserved, no duplicate events/audit logs
    const sup2 = await prisma.suppressionEntry.findUniqueOrThrow({ where: { email: contact.email } });
    expect(sup2.reason).toBe("UNSUBSCRIBE");
    expect((await prisma.send.findUniqueOrThrow({ where: { id: s0.id } })).unsubscribedAt!.toISOString()).toBe(firstUnsubAt);
    expect(await prisma.sendEvent.count({ where: { sendId: s0.id, type: "UNSUBSCRIBE" } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { entityId: s0.id, action: "suppression.add" } })).toBe(1);

    // 5. Future dispatch is blocked (0 SMTP calls)
    const futureSend = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Future",
        html: "<p>Future</p>",
        text: "Future",
        messageId: `<dc-reen-fut-${Date.now()}@focusrealm.test>`,
        status: "PENDING",
        stepIndex: 1,
        approvedAt: new Date(Date.now() - 60_000),
        scheduledFor: new Date(Date.now() - 60_000),
        templateId: t0.id,
        mailboxId: mailbox.id,
        sentByUserId: campaign.createdById,
      },
    });
    let smtpCalls = 0;
    setTransport({
      async send() {
        smtpCalls++;
        return { accepted: [contact.email], rejected: [], response: "250 OK" };
      },
      async verify() {},
    } as any);
    const prevImap = env.IMAP_POLL_ENABLED;
    (env as any).IMAP_POLL_ENABLED = true;
    try {
      const outcome = await sendOneDetailed({
        id: campaign.id,
        fromName: campaign.fromName,
        fromEmail: campaign.fromEmail,
        replyTo: null,
        mailboxId: mailbox.id,
        createdById: campaign.createdById,
      });
      expect(outcome).toBe("skipped");
      expect(smtpCalls).toBe(0);
      expect((await prisma.send.findUniqueOrThrow({ where: { id: futureSend.id } })).status).toBe("SKIPPED");
    } finally {
      (env as any).IMAP_POLL_ENABLED = prevImap;
    }

    // 6. Existing HARD_BOUNCE is NOT downgraded when resubmitting unsubscribe token
    await prisma.suppressionEntry.update({ where: { email: contact.email }, data: { reason: "HARD_BOUNCE" } });
    expect((await postUnsubscribe(publicApp, token)).status).toBe(200);
    expect((await prisma.suppressionEntry.findUniqueOrThrow({ where: { email: contact.email } })).reason).toBe("HARD_BOUNCE");
  });
});

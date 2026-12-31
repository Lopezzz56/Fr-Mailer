import express from "express";
import type { AddressInfo } from "node:net";
import { beforeEach, describe, expect, it } from "vitest";
import prisma from "../db.js";
import contactsRouter from "../routes/contacts.js";
import campaignsRouter from "../routes/campaigns.js";
import templatesRouter from "../routes/templates.js";
import { errorHandler } from "../middleware/error-handler.js";
import { requireAuth } from "../middleware/session.js";
import { onStepSent } from "./sequence-service.js";
import {
  approveCampaign,
  buildReview,
  lockCampaignForUpdate,
  reassignCampaign,
  requestApproval,
  rescheduleRemainingCampaign,
  reviewCampaign,
  submitCampaignReviewSnapshot,
  withdrawApproval,
} from "./campaign-service.js";
import {
  getCampaignReviewAudience,
  getCampaignReviewTemplates,
} from "./campaign-review-service.js";
import {
  computeSnapshotHash,
  getSnapshotById,
  iterateSnapshotRecipientBatches,
  recoverAbandonedBuildingSnapshots,
  recoverOrphanActiveSnapshots,
  transitionSnapshotStatus,
} from "./campaign-review-snapshot.js";
import { screenCampaignRecipients } from "./recipient-screening.js";
import { encryptMailboxPassword } from "./personal-mailbox.js";

function makeReq(userId: string) {
  return {
    user: { id: userId, email: "emp-snap@focusrealm.test", name: "Emp Snap", role: "EMPLOYEE", status: "ACTIVE" },
    ip: "127.0.0.1",
    headers: {},
    header: () => undefined,
  } as any;
}

function createDeferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("Campaign Review Snapshots (Phase B Remediated) — PostgreSQL 16 Integration", () => {
  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM "campaign_review_recipient_steps"`;
    await prisma.$executeRaw`DELETE FROM "campaign_review_recipients"`;
    await prisma.$executeRaw`DELETE FROM "campaign_review_snapshots"`;
    await prisma.campaignRecipientOverride.deleteMany({});
    await prisma.campaignRule.deleteMany({});
    await prisma.campaignSequenceStep.deleteMany({});
    await prisma.campaignTemplate.deleteMany({});
    await prisma.auditLog.deleteMany({});
    await prisma.campaign.deleteMany({});
    await prisma.listMembership.deleteMany({});
    await prisma.suppressionEntry.deleteMany({});
    await prisma.contact.deleteMany({});
    await prisma.contactList.deleteMany({});
    await prisma.template.deleteMany({});
  });

  async function seedUser(email: string, role: "FOUNDER" | "FOUNDER_OFFICE" | "EMPLOYEE" = "EMPLOYEE") {
    return prisma.user.upsert({
      where: { email },
      update: { role, status: "ACTIVE" },
      create: {
        email,
        name: email.split("@")[0]!,
        role,
        passwordHash: "not-used",
        status: "ACTIVE",
      },
    });
  }

  async function seedCampaignFixture(opts: { withRules?: boolean; withOverride?: boolean } = {}) {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const owner = await seedUser("emp-snap@focusrealm.test", "EMPLOYEE");
    const list = await prisma.contactList.create({
      data: { name: `Snap List ${tag}`, isShared: false, createdById: owner.id },
    });
    const c1 = await prisma.contact.create({
      data: {
        email: `alpha-${tag}@hotel.test`,
        firstName: "Alpha",
        lastName: "One",
        company: "Alpha Inn",
        hotelSegment: "LUXURY",
        hotelSegmentStatus: "VERIFIED",
        hotelSegmentConfidence: 0.95,
        emailVerificationStatus: "VALID",
        emailVerifiedAt: new Date(),
        customFields: { city: "Goa" },
      },
    });
    const c2 = await prisma.contact.create({
      data: {
        email: `beta-${tag}@hotel.test`,
        firstName: null,
        company: "Beta Resort",
        hotelSegment: "BUDGET",
        hotelSegmentStatus: "VERIFIED",
        hotelSegmentConfidence: 0.9,
        emailVerificationStatus: "VALID",
        emailVerifiedAt: new Date(),
        customFields: { city: "Jaipur" },
      },
    });
    const c3 = await prisma.contact.create({
      data: {
        email: `gamma-${tag}@hotel.test`,
        firstName: "Gamma",
        company: "Gamma Suites",
        emailVerificationStatus: "VALID",
        emailVerifiedAt: new Date(),
        customFields: {},
      },
    });
    await prisma.listMembership.createMany({
      data: [
        { contactListId: list.id, contactId: c1.id },
        { contactListId: list.id, contactId: c2.id },
        { contactListId: list.id, contactId: c3.id },
      ],
    });
    await prisma.suppressionEntry.create({
      data: { email: c3.email, reason: "UNSUBSCRIBE", source: "unsubscribe" },
    });

    const tplMain = await prisma.template.create({
      data: {
        name: `Main Template ${tag}`,
        version: 1,
        subject: "Hello {{company}}",
        bodyHtml: "<p>{{greetingLine}} Welcome to {{company}}.</p>",
        bodyText: "{{greetingLine}} Welcome to {{company}}.",
        createdById: owner.id,
      },
    });
    const tplAlt = await prisma.template.create({
      data: {
        name: `Luxury Alt ${tag}`,
        version: 2,
        subject: "VIP {{company}}",
        bodyHtml: "<p>VIP {{firstName|Team}} at {{company}}.</p>",
        bodyText: "VIP {{firstName|Team}} at {{company}}.",
        createdById: owner.id,
      },
    });
    const tplFollowUp = await prisma.template.create({
      data: {
        name: `Follow-up 1 ${tag}`,
        version: 1,
        subject: "Checking in",
        bodyHtml: "<p>Hi {{firstName|there}}, quick follow-up for {{company}}.</p>",
        bodyText: "Hi {{firstName|there}}, quick follow-up for {{company}}.",
        createdById: owner.id,
      },
    });

    const campaign = await prisma.campaign.create({
      data: {
        name: `Snap Campaign ${tag}`,
        status: "DRAFT",
        templateId: tplMain.id,
        contactListId: list.id,
        fromName: "FocusRealm",
        createdById: owner.id,
        campaignTemplates: {
          create: [
            { templateId: tplMain.id, isFallback: true, priority: 0 },
            { templateId: tplAlt.id, isFallback: false, priority: 1 },
          ],
        },
        sequenceSteps: {
          create: [
            { stepIndex: 0, purpose: "Initial Outreach", delayDays: 0, templateId: tplMain.id },
            { stepIndex: 1, purpose: "Follow-up 1", delayDays: 2, templateId: tplFollowUp.id },
          ],
        },
      },
    });

    if (opts.withRules) {
      await prisma.campaignRule.create({
        data: {
          campaignId: campaign.id,
          templateId: tplAlt.id,
          priority: 1,
          hotelSegment: "LUXURY",
          requiresVerified: true,
        },
      });
    }
    if (opts.withOverride) {
      await prisma.campaignRecipientOverride.create({
        data: {
          campaignId: campaign.id,
          contactId: c2.id,
          templateId: tplAlt.id,
          reason: "Manual VIP override",
        },
      });
    }

    return { owner, list, c1, c2, c3, tplMain, tplAlt, tplFollowUp, campaign };
  }

  it("DETERMINISTIC RACE: competing requestApproval calls leave PENDING_APPROVAL with EXACTLY ONE ACTIVE snapshot", async () => {
    const { owner, campaign } = await seedCampaignFixture();
    const aEnteredFinalize = createDeferred();
    const bEnteredFinalize = createDeferred();
    const releaseA = createDeferred();

    // Force exact interleaving: A finishes Stage 2 and waits; B finishes Stage 2 and reaches Stage 3;
    // then A enters Stage 3 first, wins DRAFT -> PENDING_APPROVAL, and B loses cleanly without withdrawing A.
    const reqA = requestApproval(makeReq(owner.id), campaign.id, {
      batchSize: 1,
      hooks: {
        beforeFinalize: async () => {
          aEnteredFinalize.resolve();
          await releaseA.promise;
        },
      },
    });

    await aEnteredFinalize.promise;

    const reqB = requestApproval(makeReq(owner.id), campaign.id, {
      batchSize: 1,
      hooks: {
        beforeFinalize: async () => {
          bEnteredFinalize.resolve();
          // Slight yield so A acquires the Stage 3 advisory lock right before B
          await new Promise((r) => setTimeout(r, 40));
        },
      },
    });

    await bEnteredFinalize.promise;
    releaseA.resolve();

    const [resA, resB] = await Promise.allSettled([reqA, reqB]);
    const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
    const rejected = [resA, resB].filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const camp = await prisma.campaign.findUnique({ where: { id: campaign.id } });
    expect(camp?.status).toBe("PENDING_APPROVAL");

    const snaps = await prisma.$queryRaw<Array<{ status: string; submissionVersion: number }>>`
      SELECT "status"::text AS "status", "submissionVersion"
      FROM "campaign_review_snapshots"
      WHERE "campaignId" = ${campaign.id}
      ORDER BY "submissionVersion" ASC
    `;
    const active = snaps.filter((s) => s.status === "ACTIVE");
    const failed = snaps.filter((s) => s.status === "FAILED");
    expect(active).toHaveLength(1);
    expect(failed).toHaveLength(1);
  });

  it("HARDENING: reassignCampaign, template attachments, rescheduleRemainingCampaign, and exact pg_locks correlated override vs approveCampaign", async () => {
    const { owner, campaign, c1, tplAlt, tplMain } = await seedCampaignFixture();
    const founder = await seedUser("founder-hard@focusrealm.test", "FOUNDER");
    const founderUser = { id: founder.id, email: founder.email, name: founder.name, role: "FOUNDER" as const, status: "ACTIVE" as const };
    const founderReq = { user: founderUser, ip: "127.0.0.1", headers: {}, header: () => undefined } as any;

    const mb = await prisma.mailboxAccount.upsert({
      where: { email: "sender-hard@focusrealm.test" },
      update: { isActive: true, lastVerifiedAt: new Date(), encryptedPassword: encryptMailboxPassword("test-pass") },
      create: {
        email: "sender-hard@focusrealm.test",
        fromName: "Hard Sender",
        encryptedPassword: encryptMailboxPassword("test-pass"),
        isActive: true,
        lastVerifiedAt: new Date(),
      },
    });
    await prisma.mailboxAccess.upsert({
      where: { mailboxId_userId: { mailboxId: mb.id, userId: owner.id } },
      update: { status: "APPROVED", isDefault: true },
      create: { userId: owner.id, mailboxId: mb.id, status: "APPROVED", isDefault: true },
    });
    await prisma.mailboxAccess.upsert({
      where: { mailboxId_userId: { mailboxId: mb.id, userId: founder.id } },
      update: { status: "APPROVED", isDefault: true },
      create: { userId: founder.id, mailboxId: mb.id, status: "APPROVED", isDefault: true },
    });
    await prisma.campaign.update({
      where: { id: campaign.id },
      data: { mailboxId: mb.id, fromEmail: mb.email, fromName: founder.name, sendRatePerMinute: 20 },
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).user = founderUser;
      next();
    });
    app.use("/api/campaigns", requireAuth, campaignsRouter);
    app.use("/api/templates", requireAuth, templatesRouter);
    app.use(errorHandler);
    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;

    try {
      // 1. Valid DRAFT reassignment works
      await reassignCampaign(founderReq, campaign.id, {
        ownerUserId: founder.id,
        mailboxId: mb.id,
        fromName: founder.name,
        reason: "Draft reassignment",
      });
      expect((await prisma.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).createdById).toBe(founder.id);

      // 2. Valid DRAFT template attach via POST /api/templates and PATCH /api/templates/:id works atomically
      const postTplDraft = await fetch(`http://127.0.0.1:${port}/api/templates`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: `Draft Attached ${Date.now()}`,
          subject: "Hi {{company}}",
          bodyHtml: "<p>Hello {{company}}</p>",
          campaignId: campaign.id,
        }),
      });
      expect(postTplDraft.status).toBe(201);

      const patchTplDraft = await fetch(`http://127.0.0.1:${port}/api/templates/${tplMain.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subject: "Hello {{company}}", campaignId: campaign.id }),
      });
      expect(patchTplDraft.status).toBe(200);

      // Submit campaign for approval
      await screenCampaignRecipients(campaign.id);
      const submitted = await requestApproval(founderReq, campaign.id);

      // 3. Template attach via POST & PATCH rejected on PENDING_APPROVAL without creating new template
      const tplCountBefore = await prisma.template.count();
      const postTplPending = await fetch(`http://127.0.0.1:${port}/api/templates`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: `Blocked Pending ${Date.now()}`,
          subject: "Hi",
          bodyHtml: "<p>Blocked</p>",
          campaignId: campaign.id,
        }),
      });
      expect(postTplPending.status).toBe(409);
      expect(await prisma.template.count()).toBe(tplCountBefore);

      const patchTplPending = await fetch(`http://127.0.0.1:${port}/api/templates/${tplAlt.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subject: "SHOULD NOT PERSIST", campaignId: campaign.id }),
      });
      expect(patchTplPending.status).toBe(409);
      expect((await prisma.template.findUniqueOrThrow({ where: { id: tplAlt.id } })).subject).not.toBe("SHOULD NOT PERSIST");

      // 4. Reassignment rejected on PENDING_APPROVAL
      await expect(
        reassignCampaign(founderReq, campaign.id, { ownerUserId: owner.id, fromName: owner.name })
      ).rejects.toThrow(/Only draft campaigns can be reassigned/i);

      // 5. EXACT pg_locks correlated concurrent POST override vs ACTUAL approveCampaign()
      let releaseApprove!: () => void;
      const readyToFinishApprove = new Promise<void>((res) => { releaseApprove = res; });
      let approveLocked!: () => void;
      const approveHoldingLock = new Promise<void>((res) => { approveLocked = res; });

      const approvePromise = approveCampaign(
        founderReq,
        campaign.id,
        { snapshotId: submitted.snapshot.id, snapshotHash: submitted.snapshot.snapshotHash! },
        {
          afterLock: async () => {
            approveLocked();
            await readyToFinishApprove;
          },
        }
      );

      await approveHoldingLock;

      // Exact 64-bit advisory lock key used by acquireSnapshotLock(tx, campaign.id)
      const lockKey = `review_snapshot:${campaign.id}`;
      const overridePromise = fetch(`http://127.0.0.1:${port}/api/campaigns/${campaign.id}/overrides`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contactId: c1.id, templateId: tplAlt.id, reason: "Race against real approveCampaign" }),
      });

      let sawExactAdvisoryWaiter = false;
      for (let i = 0; i < 80; i++) {
        const waiters = await prisma.$queryRaw<Array<{ cnt: number }>>`
          SELECT COUNT(*)::int AS "cnt"
          FROM pg_locks l
          WHERE l.locktype = 'advisory'
            AND l.granted = false
            AND (((l.classid::bigint << 32) | (l.objid::bigint & 4294967295)) = hashtextextended(${lockKey}, 0))
        `;
        if ((waiters[0]?.cnt ?? 0) > 0) {
          sawExactAdvisoryWaiter = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      if (!sawExactAdvisoryWaiter) {
        releaseApprove();
        await approvePromise;
        const earlyRes = await overridePromise;
        throw new Error(`Override did not wait on exact review_snapshot advisory lock (status=${earlyRes.status})`);
      }
      expect(sawExactAdvisoryWaiter).toBe(true);

      releaseApprove();
      await approvePromise;
      const overrideRes = await overridePromise;
      expect(overrideRes.status).toBe(409);
      expect(await prisma.campaignRecipientOverride.count({ where: { campaignId: campaign.id } })).toBe(0);

      // 6. Reassignment & template attach rejected AFTER approval
      await expect(
        reassignCampaign(founderReq, campaign.id, { ownerUserId: owner.id, fromName: owner.name })
      ).rejects.toThrow(/Only draft campaigns can be reassigned/i);

      const postTplApproved = await fetch(`http://127.0.0.1:${port}/api/templates`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: `Blocked Approved ${Date.now()}`,
          subject: "Hi",
          bodyHtml: "<p>Blocked</p>",
          campaignId: campaign.id,
        }),
      });
      expect(postTplApproved.status).toBe(409);

      // 7. rescheduleRemainingCampaign locks and rejects after concurrent status transition APPROVED -> DRAFT
      let releaseTransition!: () => void;
      const readyToCommit = new Promise<void>((res) => { releaseTransition = res; });
      let lockHeld!: () => void;
      const holdingForReschedule = new Promise<void>((res) => { lockHeld = res; });

      const cancelTx = prisma.$transaction(async (tx) => {
        await lockCampaignForUpdate(tx, campaign.id);
        lockHeld();
        await readyToCommit;
        await tx.campaign.update({ where: { id: campaign.id }, data: { status: "DRAFT" } });
      });
      await holdingForReschedule;

      const reschedulePromise = rescheduleRemainingCampaign(founderReq, campaign.id, {
        timezone: "Asia/Kolkata",
        steps: [],
      });

      let sawRescheduleWaiter = false;
      for (let i = 0; i < 80; i++) {
        const waiters = await prisma.$queryRaw<Array<{ cnt: number }>>`
          SELECT COUNT(*)::int AS "cnt"
          FROM pg_locks l
          WHERE l.locktype = 'advisory'
            AND l.granted = false
            AND (((l.classid::bigint << 32) | (l.objid::bigint & 4294967295)) = hashtextextended(${lockKey}, 0))
        `;
        if ((waiters[0]?.cnt ?? 0) > 0) {
          sawRescheduleWaiter = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(sawRescheduleWaiter).toBe(true);

      releaseTransition();
      await cancelTx;
      await expect(reschedulePromise).rejects.toThrow(/Only approved, sending, or paused campaigns/i);
    } finally {
      server.close();
    }
  });

  it("PENDING_APPROVAL LOCK & OVERRIDES: rejects PATCH and POST/DELETE overrides on PENDING_APPROVAL, serializes concurrent DRAFT override vs lockCampaignForUpdate, permits DRAFT edits, and rejects missing deliverySettings", async () => {
    const { owner, campaign, c1, tplAlt } = await seedCampaignFixture();
    const founder = await seedUser("founder-lock@focusrealm.test", "FOUNDER");
    const founderUser = { id: founder.id, email: founder.email, name: founder.name, role: "FOUNDER" as const, status: "ACTIVE" as const };
    const founderReq = { user: founderUser, ip: "127.0.0.1", headers: {}, header: () => undefined } as any;

    const mb = await prisma.mailboxAccount.upsert({
      where: { email: "sender-lock@focusrealm.test" },
      update: { isActive: true, lastVerifiedAt: new Date(), encryptedPassword: encryptMailboxPassword("test-pass") },
      create: {
        email: "sender-lock@focusrealm.test",
        fromName: "Lock Sender",
        encryptedPassword: encryptMailboxPassword("test-pass"),
        isActive: true,
        lastVerifiedAt: new Date(),
      },
    });
    await prisma.mailboxAccess.upsert({
      where: { mailboxId_userId: { mailboxId: mb.id, userId: owner.id } },
      update: { status: "APPROVED", isDefault: true },
      create: { userId: owner.id, mailboxId: mb.id, status: "APPROVED", isDefault: true },
    });
    await prisma.mailboxAccess.upsert({
      where: { mailboxId_userId: { mailboxId: mb.id, userId: founder.id } },
      update: { status: "APPROVED", isDefault: true },
      create: { userId: founder.id, mailboxId: mb.id, status: "APPROVED", isDefault: true },
    });
    await prisma.campaign.update({
      where: { id: campaign.id },
      data: { mailboxId: mb.id, fromEmail: mb.email, fromName: "Original Sender", sendRatePerMinute: 20 },
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).user = founderUser;
      next();
    });
    app.use("/api/campaigns", requireAuth, campaignsRouter);
    app.use(errorHandler);
    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;

    try {
      // 1. Permitted edits in DRAFT still work (PATCH, POST override, DELETE override)
      const draftPatch = await fetch(`http://127.0.0.1:${port}/api/campaigns/${campaign.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sendRatePerMinute: 25 }),
      });
      expect(draftPatch.status).toBe(200);

      const draftPostOverride = await fetch(`http://127.0.0.1:${port}/api/campaigns/${campaign.id}/overrides`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contactId: c1.id, templateId: tplAlt.id, reason: "Draft override" }),
      });
      expect(draftPostOverride.status).toBe(200);

      const draftDelOverride = await fetch(`http://127.0.0.1:${port}/api/campaigns/${campaign.id}/overrides/${c1.id}`, {
        method: "DELETE",
      });
      expect(draftDelOverride.status).toBe(200);

      // 2. Concurrent POST override (passes pre-tx DRAFT assertEditable) vs locked status transition
      let releaseTransition!: () => void;
      const readyToCommit = new Promise<void>((res) => { releaseTransition = res; });
      let txEntered!: () => void;
      const txHoldingLock = new Promise<void>((res) => { txEntered = res; });

      const transitionTx = prisma.$transaction(async (tx) => {
        await lockCampaignForUpdate(tx, campaign.id);
        txEntered();
        await readyToCommit;
        await tx.campaign.update({
          where: { id: campaign.id },
          data: { status: "PENDING_APPROVAL", approvalRequestedById: owner.id, approvalRequestedAt: new Date() },
        });
      });

      await txHoldingLock;

      const raceOverridePromise = fetch(`http://127.0.0.1:${port}/api/campaigns/${campaign.id}/overrides`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contactId: c1.id, templateId: tplAlt.id, reason: "Race override" }),
      });

      let sawLockWait = false;
      for (let i = 0; i < 80; i++) {
        const waiters = await prisma.$queryRaw<Array<{ cnt: number }>>`
          SELECT COUNT(*)::int AS "cnt"
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND wait_event IN ('advisory', 'transactionid', 'tuple')
            AND pid <> pg_backend_pid()
        `;
        if ((waiters[0]?.cnt ?? 0) > 0) {
          sawLockWait = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      if (!sawLockWait) {
        releaseTransition();
        await transitionTx;
        const earlyRes = await raceOverridePromise;
        throw new Error(`POST override did not block on DB lock (status=${earlyRes.status}, body=${await earlyRes.text()})`);
      }
      expect(sawLockWait).toBe(true);

      releaseTransition();
      await transitionTx;
      const raceOverrideRes = await raceOverridePromise;
      expect(raceOverrideRes.status).toBe(409);

      // Verify no override row was created during the race
      expect(await prisma.campaignRecipientOverride.count({ where: { campaignId: campaign.id } })).toBe(0);

      // 3. All snapshot-bound edit paths are rejected with 409 while PENDING_APPROVAL (even for FOUNDER)
      const pendingPatch = await fetch(`http://127.0.0.1:${port}/api/campaigns/${campaign.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sendRatePerMinute: 55, automationMode: "AUTOMATIC" }),
      });
      expect(pendingPatch.status).toBe(409);

      const pendingPostOverride = await fetch(`http://127.0.0.1:${port}/api/campaigns/${campaign.id}/overrides`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contactId: c1.id, templateId: tplAlt.id, reason: "Pending override" }),
      });
      expect(pendingPostOverride.status).toBe(409);

      const pendingDelOverride = await fetch(`http://127.0.0.1:${port}/api/campaigns/${campaign.id}/overrides/${c1.id}`, {
        method: "DELETE",
      });
      expect(pendingDelOverride.status).toBe(409);

      const pendingPutSequence = await fetch(`http://127.0.0.1:${port}/api/campaigns/${campaign.id}/sequence`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          automationMode: "AUTOMATIC",
          sequenceSteps: [{ stepIndex: 0, purpose: "Initial Outreach", delayDays: 0, delayBusinessDaysOnly: true, subjectMode: "STANDALONE", templateId: tplAlt.id }],
        }),
      });
      expect(pendingPutSequence.status).toBe(409);

      // 4. Missing/malformed deliverySettings on ACTIVE snapshot MUST fail closed (SNAPSHOT_INVALID)
      await prisma.campaign.update({ where: { id: campaign.id }, data: { status: "DRAFT" } });
      await screenCampaignRecipients(campaign.id);
      const submitted = await requestApproval(makeReq(owner.id), campaign.id);
      await prisma.$executeRaw`
        UPDATE "campaign_review_snapshots"
        SET "templateConfig" = "templateConfig" - 'deliverySettings'
        WHERE "id" = ${submitted.snapshot.id}
      `;
      await expect(
        approveCampaign(founderReq, campaign.id, {
          snapshotId: submitted.snapshot.id,
          snapshotHash: submitted.snapshot.snapshotHash!,
        })
      ).rejects.toThrow(/missing valid frozen delivery settings/i);

      // 5. After restoring valid settings and approving, PATCH is still rejected (409)
      await prisma.$executeRaw`
        UPDATE "campaign_review_snapshots"
        SET "templateConfig" = jsonb_set(
          "templateConfig",
          '{deliverySettings}',
          ${JSON.stringify({
            fromName: "Original Sender",
            fromEmail: mb.email,
            replyTo: null,
            mailboxId: mb.id,
            outreachIdentityId: null,
            sendRatePerMinute: 25,
            automationMode: "APPROVAL_REQUIRED",
            scheduleConfig: null,
          })}::jsonb
        )
        WHERE "id" = ${submitted.snapshot.id}
      `;
      await approveCampaign(founderReq, campaign.id, {
        snapshotId: submitted.snapshot.id,
        snapshotHash: submitted.snapshot.snapshotHash!,
      });
      const postApprovalPatch = await fetch(`http://127.0.0.1:${port}/api/campaigns/${campaign.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sendRatePerMinute: 60 }),
      });
      expect(postApprovalPatch.status).toBe(409);
    } finally {
      server.close();
    }
  });

  it("PRESERVES DELIVERY SETTINGS: pending sender/rate/automation/schedule changes reject approval with REVIEW_STALE", async () => {
    const { owner, campaign } = await seedCampaignFixture();
    const founder = await seedUser("founder-ds@focusrealm.test", "FOUNDER");
    const founderReq = {
      user: { id: founder.id, email: founder.email, name: founder.name, role: "FOUNDER", status: "ACTIVE" },
      ip: "127.0.0.1",
      headers: {},
      header: () => undefined,
    } as any;
    const mb = await prisma.mailboxAccount.upsert({
      where: { email: "sender-ds@focusrealm.test" },
      update: { isActive: true, lastVerifiedAt: new Date(), encryptedPassword: encryptMailboxPassword("test-pass") },
      create: {
        email: "sender-ds@focusrealm.test",
        fromName: "DS Sender",
        encryptedPassword: encryptMailboxPassword("test-pass"),
        isActive: true,
        lastVerifiedAt: new Date(),
      },
    });
    await prisma.mailboxAccess.upsert({
      where: { mailboxId_userId: { mailboxId: mb.id, userId: owner.id } },
      update: { status: "APPROVED", isDefault: true },
      create: { userId: owner.id, mailboxId: mb.id, status: "APPROVED", isDefault: true },
    });
    await prisma.mailboxAccess.upsert({
      where: { mailboxId_userId: { mailboxId: mb.id, userId: founder.id } },
      update: { status: "APPROVED", isDefault: true },
      create: { userId: founder.id, mailboxId: mb.id, status: "APPROVED", isDefault: true },
    });
    await prisma.campaign.update({ where: { id: campaign.id }, data: { mailboxId: mb.id, fromEmail: mb.email } });
    await screenCampaignRecipients(campaign.id);

    const submitted = await requestApproval(makeReq(owner.id), campaign.id);

    // Mutate delivery settings while PENDING_APPROVAL
    await prisma.campaign.update({
      where: { id: campaign.id },
      data: { fromName: "TAMPERED SENDER", sendRatePerMinute: 99 },
    });

    await expect(
      approveCampaign(founderReq, campaign.id, {
        snapshotId: submitted.snapshot.id,
        snapshotHash: submitted.snapshot.snapshotHash!,
      })
    ).rejects.toThrow(/sender|automation|rate|schedule/i);
  });

  it("NESTED CONTACT CREATION: actual POST /api/contacts blocks on contact_lists FOR UPDATE during Stage 3 FOR SHARE", async () => {
    const { owner, campaign, list } = await seedCampaignFixture();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).user = {
        id: owner.id,
        email: owner.email,
        name: owner.name,
        role: "FOUNDER", // can view list + contacts.manage
        status: "ACTIVE",
      };
      next();
    });
    app.use("/api/contacts", requireAuth, contactsRouter);
    app.use(errorHandler);

    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;
    try {
      let postFinishedDuringTx = false;
      let postPromise!: Promise<Response>;

      const finalized = await submitCampaignReviewSnapshot(campaign.id, owner.id, {
        batchSize: 2,
        hooks: {
          afterFinalFingerprintRead: async () => {
            postPromise = fetch(`http://127.0.0.1:${port}/api/contacts`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                email: `nested-${Date.now()}@hotel.test`,
                firstName: "Nested",
                company: "Nested Inn",
                listIds: [list.id],
              }),
            }).then((res) => {
              postFinishedDuringTx = true;
              return res;
            });
            await new Promise((r) => setTimeout(r, 120));
            expect(postFinishedDuringTx).toBe(false);
          },
        },
      });

      const res = await postPromise;
      expect(res.status).toBe(201);
      expect(postFinishedDuringTx).toBe(true);
      expect(finalized.recipientCount).toBe(3); // nested contact excluded from snapshot
    } finally {
      server.close();
    }
  });

  it("FAIL-CLOSED FOLLOW-UP: onStepSent throws on missing frozen recipient or missing sequence config when APPROVED snapshot exists, and preserves legacy fallback", async () => {
    const { owner, campaign, c1, tplMain, tplFollowUp } = await seedCampaignFixture();

    // Create an APPROVED snapshot with valid sequenceSteps but WITHOUT c1 in recipients
    await prisma.$executeRaw`
      INSERT INTO "campaign_review_snapshots" (
        "id", "campaignId", "submissionVersion", "configFingerprint",
        "status", "submittedById", "templateConfig", "createdAt", "updatedAt"
      ) VALUES (
        'crs_approved_missing_rec', ${campaign.id}, 1, 'fp_x',
        'APPROVED'::"ReviewSnapshotStatus", ${owner.id},
        ${JSON.stringify({
          outreachType: "CUSTOMER_OUTREACH",
          templateId: tplMain.id,
          contactListId: campaign.contactListId,
          assignmentMode: "SEQUENCE_ONLY",
          hasUnsubscribeFooter: true,
          deliverySettings: null,
          templates: [],
          sequenceSteps: [
            { stepIndex: 0, templateId: tplMain.id, templateName: "Main", templateVersion: 1, subject: "Hi", bodyHtml: "<p>Hi</p>", bodyText: "Hi", subjectMode: "STANDALONE", customSubject: null, delayDays: 0, delayBusinessDaysOnly: true, purpose: "Initial", attachments: [] },
            { stepIndex: 1, templateId: tplFollowUp.id, templateName: "FU1", templateVersion: 1, subject: "FU", bodyHtml: "<p>FU {{firstName}}</p>", bodyText: "FU {{firstName}}", subjectMode: "STANDALONE", customSubject: null, delayDays: 2, delayBusinessDaysOnly: true, purpose: "Follow-up", attachments: [] },
          ],
          rules: [],
          overrides: [],
        })}::jsonb,
        NOW(), NOW()
      )
    `;

    const sendMissingRec = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: c1.id,
        email: c1.email,
        stepIndex: 0,
        subject: "Hi",
        html: "<p>Hi</p>",
        text: "Hi",
        status: "SENT",
        sentAt: new Date(),
        messageId: `<m-miss-${Date.now()}@focusrealm.test>`,
      },
    });
    await expect(onStepSent(sendMissingRec.id)).rejects.toThrow(/Missing frozen recipient merge data/i);

    // Now test missing/corrupt frozen sequence configuration
    await prisma.$executeRaw`
      UPDATE "campaign_review_snapshots"
      SET "templateConfig" = '{}'::jsonb
      WHERE "id" = 'crs_approved_missing_rec'
    `;
    await expect(onStepSent(sendMissingRec.id)).rejects.toThrow(/missing frozen sequence configuration/i);

    // Legacy campaign without any snapshot still schedules follow-up normally
    const legacy = await seedCampaignFixture();
    const legacySend = await prisma.send.create({
      data: {
        campaignId: legacy.campaign.id,
        contactId: legacy.c1.id,
        email: legacy.c1.email,
        stepIndex: 0,
        subject: "Legacy",
        html: "<p>Legacy</p>",
        text: "Legacy",
        status: "SENT",
        sentAt: new Date(),
        messageId: `<m-legacy-${Date.now()}@focusrealm.test>`,
      },
    });
    await onStepSent(legacySend.id);
    const legacyFollowUp = await prisma.send.findFirst({ where: { campaignId: legacy.campaign.id, stepIndex: 1 } });
    expect(legacyFollowUp).toBeTruthy();
  });

  it("FROZEN TEMPLATE PREVIEW & BATCHED REVIEW: renders custom/phone/segment fields accurately and iterates batches deterministically", async () => {
    const { owner, campaign, c1, tplMain } = await seedCampaignFixture();
    await prisma.contact.update({
      where: { id: c1.id },
      data: { phone: "+91-9998887776", customFields: { city: "Panaji" } },
    });
    await prisma.template.update({
      where: { id: tplMain.id },
      data: {
        subject: "Hello {{company}} ({{city}})",
        bodyHtml: "<p>{{greetingLine}} Phone: {{phone}}, Segment: {{hotelSegment}}</p>",
        bodyText: "{{greetingLine}} Phone: {{phone}}, Segment: {{hotelSegment}}",
      },
    });

    const submitted = await requestApproval(makeReq(owner.id), campaign.id);

    // Verify getCampaignReviewTemplates renders frozen custom + phone + hotelSegment with ZERO missingFields
    const tpls = await getCampaignReviewTemplates(campaign.id);
    const mainPreview = tpls.templates.find((t) => t.id === tplMain.id)?.samplePreview;
    expect(mainPreview?.subject).toContain("Panaji");
    expect(mainPreview?.html).toContain("+91-9998887776");
    expect(mainPreview?.html).toContain("LUXURY");
    expect(mainPreview?.missingFields).toEqual([]);

    // Verify reviewCampaign() returns SQL-aggregated counts + snapshot metadata + 5-max sample
    const rev = await reviewCampaign(campaign.id);
    expect(rev.snapshotId).toBe(submitted.snapshot.id);
    expect(rev.snapshotHash).toBe(submitted.snapshot.snapshotHash);
    expect(rev.submissionVersion).toBe(1);
    expect(rev.total).toBe(3);

    // Verify keyset batch iterator yields all 3 recipients deterministically at batchSize=2
    const seenEmails: string[] = [];
    for await (const batch of iterateSnapshotRecipientBatches(submitted.snapshot.id, 2)) {
      seenEmails.push(...batch.map((r) => r.email.toLowerCase()));
    }
    expect(seenEmails).toHaveLength(3);
    expect(seenEmails).toEqual([...seenEmails].sort());
  });

  it("HASH PARITY: persisted snapshotHash matches canonical computeSnapshotHash() verbatim", async () => {
    const { owner, campaign } = await seedCampaignFixture();
    const finalized = await submitCampaignReviewSnapshot(campaign.id, owner.id, { batchSize: 1 });

    const pairs = await prisma.$queryRaw<Array<{ email: string; recipientDigest: string }>>`
      SELECT lower("email"::text) AS "email", "recipientDigest"
      FROM "campaign_review_recipients"
      WHERE "snapshotId" = ${finalized.snapshot.id}
      ORDER BY lower("email"::text) ASC, "id" ASC
    `;
    const expected = computeSnapshotHash(finalized.configFingerprint, pairs);
    expect(finalized.snapshot.snapshotHash).toBe(expected);
  });

  it("PHANTOM INSERT: parent contact_lists FOR SHARE lock blocks concurrent membership INSERT until Stage 3 commits", async () => {
    const { owner, campaign, list } = await seedCampaignFixture();
    let insertCommittedDuringTx = false;
    let insertPromise!: Promise<unknown>;

    const extra = await prisma.contact.create({
      data: { email: `phantom-${Date.now()}@hotel.test`, firstName: "Phantom", company: "Phantom Inn" },
    });

    const finalized = await submitCampaignReviewSnapshot(campaign.id, owner.id, {
      batchSize: 2,
      hooks: {
        afterFinalFingerprintRead: async () => {
          insertPromise = prisma
            .$transaction(async (tx) => {
              await tx.$queryRaw`SELECT "id" FROM "contact_lists" WHERE "id" = ${list.id} FOR UPDATE`;
              await tx.listMembership.create({ data: { contactListId: list.id, contactId: extra.id } });
            })
            .then(() => {
              insertCommittedDuringTx = true;
            });
          await new Promise((r) => setTimeout(r, 120));
          expect(insertCommittedDuringTx).toBe(false);
        },
      },
    });

    await insertPromise;
    expect(insertCommittedDuringTx).toBe(true);
    expect(finalized.recipientCount).toBe(3); // phantom insert excluded cleanly from snapshot
  });

  it("SNAPSHOT-BACKED REVIEW & APPROVAL: serves frozen content with live compliance and transitions ACTIVE -> APPROVED atomically", async () => {
    const { owner, campaign, c1, c2, tplMain } = await seedCampaignFixture();
    const founder = await seedUser("founder-snap@focusrealm.test", "FOUNDER");
    const founderReq = {
      user: { id: founder.id, email: founder.email, name: founder.name, role: "FOUNDER", status: "ACTIVE" },
      ip: "127.0.0.1",
      headers: {},
      header: () => undefined,
    } as any;

    // Need a mailbox for approveCampaign() revalidateSendAuthority
    const mb = await prisma.mailboxAccount.upsert({
      where: { email: "sender-snap@focusrealm.test" },
      update: { isActive: true, lastVerifiedAt: new Date(), encryptedPassword: encryptMailboxPassword("test-pass") },
      create: {
        email: "sender-snap@focusrealm.test",
        fromName: "Snap Sender",
        encryptedPassword: encryptMailboxPassword("test-pass"),
        isActive: true,
        lastVerifiedAt: new Date(),
      },
    });
    await prisma.mailboxAccess.upsert({
      where: { mailboxId_userId: { mailboxId: mb.id, userId: owner.id } },
      update: { status: "APPROVED", isDefault: true },
      create: { userId: owner.id, mailboxId: mb.id, status: "APPROVED", isDefault: true },
    });
    await prisma.mailboxAccess.upsert({
      where: { mailboxId_userId: { mailboxId: mb.id, userId: founder.id } },
      update: { status: "APPROVED", isDefault: true },
      create: { userId: founder.id, mailboxId: mb.id, status: "APPROVED", isDefault: true },
    });
    await prisma.campaign.update({ where: { id: campaign.id }, data: { mailboxId: mb.id, fromEmail: mb.email } });
    await screenCampaignRecipients(campaign.id);

    const submitted = await requestApproval(makeReq(owner.id), campaign.id);

    // Mutate live template & contact AND add a live suppression AFTER submission
    await prisma.template.update({
      where: { id: tplMain.id },
      data: { bodyHtml: "<p>LIVE MUTATION SHOULD NOT APPEAR</p>", version: 99 },
    });
    await prisma.contact.update({
      where: { id: c1.id },
      data: { company: "LIVE RENAMED COMPANY" },
    });
    await prisma.suppressionEntry.create({
      data: { email: c2.email, reason: "MANUAL", source: "manual" },
    });

    // Review templates & audience MUST still serve frozen snapshot content + LIVE suppression overlay
    const reviewTpls = await getCampaignReviewTemplates(campaign.id);
    expect(reviewTpls.templates.find((t) => t.id === tplMain.id)?.bodyHtml).not.toContain("LIVE MUTATION");
    expect(reviewTpls.templates.find((t) => t.id === tplMain.id)?.scope).toBe("SNAPSHOT");

    const reviewAud = await getCampaignReviewAudience(campaign.id, { page: 1, pageSize: 10, filter: "suppressed" });
    expect(reviewAud.items.some((i) => i.email.toLowerCase() === c2.email.toLowerCase())).toBe(true);

    // Approval with missing or wrong snapshotHash MUST fail closed (never fall back to live)
    await expect(
      approveCampaign(founderReq, campaign.id, { snapshotId: submitted.snapshot.id, snapshotHash: "bad_hash" })
    ).rejects.toThrow(/snapshot/i);

    await expect(
      approveCampaign(founderReq, campaign.id, { contentHash: "legacy", ready: 1 })
    ).rejects.toThrow(/snapshot/i);

    // Valid snapshot approval succeeds atomically and uses frozen template/contact values
    await approveCampaign(founderReq, campaign.id, {
      snapshotId: submitted.snapshot.id,
      snapshotHash: submitted.snapshot.snapshotHash!,
    });

    const snapAfter = await getSnapshotById(submitted.snapshot.id);
    expect(snapAfter?.status).toBe("APPROVED");
    expect(snapAfter?.decidedById).toBe(founder.id);
    expect(snapAfter?.decidedAt).toBeTruthy();

    // Post-approval review remains snapshot-backed
    const postApprovalTpls = await getCampaignReviewTemplates(campaign.id);
    expect(postApprovalTpls.templates.find((t) => t.id === tplMain.id)?.bodyHtml).not.toContain("LIVE MUTATION");

    // Approved Send row for c1 carries frozen company name (not LIVE RENAMED COMPANY);
    // dynamically suppressed c2 is recorded as SKIPPED (never PENDING/sendable)
    const sends = await prisma.send.findMany({ where: { campaignId: campaign.id } });
    const c2Send = sends.find((s) => s.email.toLowerCase() === c2.email.toLowerCase());
    expect(c2Send?.status).toBe("SKIPPED");
    const c1Send = sends.find((s) => s.email.toLowerCase() === c1.email.toLowerCase());
    expect(c1Send?.status).toBe("PENDING");
    expect(c1Send?.html).toContain("Alpha Inn");
    expect(c1Send?.html).not.toContain("LIVE RENAMED COMPANY");
    expect(c1Send?.html).not.toContain("LIVE MUTATION");
  });

  it("DB-level partial unique index rejects two concurrent ACTIVE snapshots for the same campaign", async () => {
    const { owner, campaign } = await seedCampaignFixture();
    await prisma.$executeRaw`
      INSERT INTO "campaign_review_snapshots" (
        "id", "campaignId", "submissionVersion", "configFingerprint",
        "status", "submittedById", "templateConfig", "createdAt", "updatedAt"
      ) VALUES (
        'crs_active_1', ${campaign.id}, 1, 'fp_1',
        'ACTIVE'::"ReviewSnapshotStatus", ${owner.id}, '{}'::jsonb, NOW(), NOW()
      )
    `;

    await expect(
      prisma.$executeRaw`
        INSERT INTO "campaign_review_snapshots" (
          "id", "campaignId", "submissionVersion", "configFingerprint",
          "status", "submittedById", "templateConfig", "createdAt", "updatedAt"
        ) VALUES (
          'crs_active_2', ${campaign.id}, 2, 'fp_2',
          'ACTIVE'::"ReviewSnapshotStatus", ${owner.id}, '{}'::jsonb, NOW(), NOW()
        )
      `
    ).rejects.toThrow(/23505|already exists|unique|duplicate/i);
  });

  it("FOR SHARE lock serializes contact mutation attempted after final fingerprint read until activation commits", async () => {
    const { owner, campaign, c1 } = await seedCampaignFixture();
    let updateCommittedDuringTx = false;
    let updatePromise!: Promise<unknown>;

    const finalized = await submitCampaignReviewSnapshot(campaign.id, owner.id, {
      batchSize: 2,
      hooks: {
        afterFinalFingerprintRead: async () => {
          // Attempt a concurrent contact UPDATE from a separate connection.
          // Because Stage 3 holds FOR SHARE on contacts, this UPDATE must wait until commit!
          updatePromise = prisma.contact
            .update({ where: { id: c1.id }, data: { company: "Post-Lock Rename" } })
            .then(() => {
              updateCommittedDuringTx = true;
            });
          await new Promise((r) => setTimeout(r, 120));
          expect(updateCommittedDuringTx).toBe(false);
        },
      },
    });

    await updatePromise;
    expect(updateCommittedDuringTx).toBe(true);
    expect(finalized.snapshot.status).toBe("ACTIVE");
  });

  it("withdrawApproval transitions both campaign and ACTIVE snapshot cleanly", async () => {
    const { owner, campaign } = await seedCampaignFixture();
    await requestApproval(makeReq(owner.id), campaign.id);
    await withdrawApproval(makeReq(owner.id), campaign.id, "Need edits");

    const camp = await prisma.campaign.findUnique({ where: { id: campaign.id } });
    expect(camp?.status).toBe("DRAFT");

    const snaps = await prisma.$queryRaw<Array<{ status: string; decisionNote: string | null }>>`
      SELECT "status"::text AS "status", "decisionNote"
      FROM "campaign_review_snapshots"
      WHERE "campaignId" = ${campaign.id}
    `;
    expect(snaps).toHaveLength(1);
    expect(snaps[0]!.status).toBe("WITHDRAWN");
    expect(snaps[0]!.decisionNote).toBe("Need edits");
  });

  it("recovers orphan ACTIVE snapshots on DRAFT campaigns without touching PENDING_APPROVAL campaigns", async () => {
    const f1 = await seedCampaignFixture();
    const f2 = await seedCampaignFixture();
    const oldDate = new Date(Date.now() - 60 * 60 * 1000);

    await prisma.$executeRaw`
      INSERT INTO "campaign_review_snapshots" (
        "id", "campaignId", "submissionVersion", "configFingerprint",
        "status", "submittedById", "templateConfig", "createdAt", "updatedAt"
      ) VALUES (
        'crs_orphan_draft', ${f1.campaign.id}, 1, 'fp_1',
        'ACTIVE'::"ReviewSnapshotStatus", ${f1.owner.id}, '{}'::jsonb, ${oldDate}, ${oldDate}
      )
    `;
    await prisma.campaign.update({ where: { id: f2.campaign.id }, data: { status: "PENDING_APPROVAL" } });
    await prisma.$executeRaw`
      INSERT INTO "campaign_review_snapshots" (
        "id", "campaignId", "submissionVersion", "configFingerprint",
        "status", "submittedById", "templateConfig", "createdAt", "updatedAt"
      ) VALUES (
        'crs_live_pending', ${f2.campaign.id}, 1, 'fp_2',
        'ACTIVE'::"ReviewSnapshotStatus", ${f2.owner.id}, '{}'::jsonb, ${oldDate}, ${oldDate}
      )
    `;

    const recovered = await recoverOrphanActiveSnapshots({ maxAgeMs: 10 * 60 * 1000 });
    expect(recovered).toBe(1);
    expect((await getSnapshotById("crs_orphan_draft"))?.status).toBe("WITHDRAWN");
    expect((await getSnapshotById("crs_live_pending"))?.status).toBe("ACTIVE");
  });

  it("detects contact, list, template, rule, and override edits mid-build and fails closed", async () => {
    const f1 = await seedCampaignFixture();
    await expect(
      submitCampaignReviewSnapshot(f1.campaign.id, f1.owner.id, {
        batchSize: 1,
        hooks: {
          afterBatch: async (i) => {
            if (i === 0) {
              await prisma.contact.update({ where: { id: f1.c1.id }, data: { company: "Renamed" } });
            }
          },
        },
      })
    ).rejects.toThrow(/changed during submission/i);

    const f2 = await seedCampaignFixture();
    await expect(
      submitCampaignReviewSnapshot(f2.campaign.id, f2.owner.id, {
        batchSize: 1,
        hooks: {
          afterBatch: async (i) => {
            if (i === 0) {
              const extra = await prisma.contact.create({ data: { email: `late-${Date.now()}@hotel.test`, company: "Late" } });
              await prisma.listMembership.create({ data: { contactListId: f2.list.id, contactId: extra.id } });
            }
          },
        },
      })
    ).rejects.toThrow(/changed during submission/i);

    const f3 = await seedCampaignFixture();
    await expect(
      submitCampaignReviewSnapshot(f3.campaign.id, f3.owner.id, {
        batchSize: 1,
        hooks: {
          afterBatch: async (i) => {
            if (i === 0) {
              await prisma.template.update({ where: { id: f3.tplFollowUp.id }, data: { bodyHtml: "<p>Edited</p>" } });
            }
          },
        },
      })
    ).rejects.toThrow(/changed during submission/i);

    const f4 = await seedCampaignFixture();
    await expect(
      submitCampaignReviewSnapshot(f4.campaign.id, f4.owner.id, {
        batchSize: 1,
        hooks: {
          afterBatch: async (i) => {
            if (i === 0) {
              await prisma.campaignRule.create({ data: { campaignId: f4.campaign.id, templateId: f4.tplAlt.id, priority: 1 } });
            }
          },
        },
      })
    ).rejects.toThrow(/changed during submission/i);

    const f5 = await seedCampaignFixture();
    await expect(
      submitCampaignReviewSnapshot(f5.campaign.id, f5.owner.id, {
        batchSize: 1,
        hooks: {
          afterBatch: async (i) => {
            if (i === 0) {
              await prisma.campaignRecipientOverride.create({ data: { campaignId: f5.campaign.id, contactId: f5.c1.id, templateId: f5.tplAlt.id } });
            }
          },
        },
      })
    ).rejects.toThrow(/changed during submission/i);
  });

  it("preserves multi-template parity, enforces lifecycle transitions, and handles partial batch failure + retry + abandoned recovery", async () => {
    const { owner, campaign, c1, c2 } = await seedCampaignFixture({ withRules: true, withOverride: true });
    const reviewWork = await buildReview(campaign.id);
    const finalized = await submitCampaignReviewSnapshot(campaign.id, owner.id);

    const step0Rows = await prisma.$queryRaw<
      Array<{ email: string; templateId: string; templateVersion: number; assignmentSource: string }>
    >`
      SELECT lower(r."email"::text) AS "email", s."templateId", s."templateVersion", s."assignmentSource"
      FROM "campaign_review_recipient_steps" s
      INNER JOIN "campaign_review_recipients" r ON r."id" = s."recipientId"
      WHERE r."snapshotId" = ${finalized.snapshot.id} AND s."stepIndex" = 0
    `;
    const byEmail = new Map(step0Rows.map((r) => [r.email, r]));
    for (const ready of reviewWork.ready) {
      const snapRow = byEmail.get(ready.email.toLowerCase());
      expect(snapRow?.templateId).toBe(ready.templateId);
      expect(snapRow?.assignmentSource).toBe(ready.assignmentSource);
    }
    expect(byEmail.get(c1.email.toLowerCase())?.assignmentSource).toBe("RULE");
    expect(byEmail.get(c2.email.toLowerCase())?.assignmentSource).toBe("OVERRIDE");

    // Partial batch failure + retry
    await expect(
      submitCampaignReviewSnapshot(campaign.id, owner.id, {
        batchSize: 1,
        hooks: { afterBatch: async (i) => { if (i === 1) throw new Error("Boom batch 1"); } },
      })
    ).rejects.toThrow("Boom batch 1");

    const retry = await submitCampaignReviewSnapshot(campaign.id, owner.id, { batchSize: 1 });
    expect(retry.snapshot.submissionVersion).toBe(3);
    expect(retry.snapshot.status).toBe("ACTIVE");

    // Enforce transition guard in DB tx
    await prisma.$transaction(async (tx) => {
      await transitionSnapshotStatus(tx, retry.snapshot.id, "WITHDRAWN", "Audit test");
    });
    await expect(
      prisma.$transaction(async (tx) => {
        await transitionSnapshotStatus(tx, retry.snapshot.id, "ACTIVE");
      })
    ).rejects.toThrow(/Cannot transition/);

    // Abandoned BUILDING recovery
    const staleDate = new Date(Date.now() - 60 * 60 * 1000);
    await prisma.$executeRaw`
      INSERT INTO "campaign_review_snapshots" (
        "id", "campaignId", "submissionVersion", "configFingerprint",
        "status", "submittedById", "templateConfig", "createdAt", "updatedAt"
      ) VALUES (
        'crs_abandoned_rem', ${campaign.id}, 4, 'fp_old',
        'BUILDING'::"ReviewSnapshotStatus", ${owner.id}, '{}'::jsonb, ${staleDate}, ${staleDate}
      )
    `;
    expect(await recoverAbandonedBuildingSnapshots({ campaignId: campaign.id, maxAgeMs: 10 * 60 * 1000 })).toBe(1);
    expect((await getSnapshotById("crs_abandoned_rem"))?.status).toBe("FAILED");
  });
});

import { describe, it, expect, beforeEach } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import prisma from "../db.js";
import campaignsRouter from "../routes/campaigns.js";
import { errorHandler } from "../middleware/error-handler.js";
import { requireAuth } from "../middleware/session.js";

function buildTestApp(user?: {
  id: string;
  email: string;
  name: string;
  role: "FOUNDER" | "FOUNDER_OFFICE" | "EMPLOYEE";
  status: "ACTIVE" | "DISABLED" | "INVITED";
  canSendWithoutApproval?: boolean;
}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (user) (req as any).user = user;
    next();
  });
  app.use("/api/campaigns", requireAuth, campaignsRouter);
  app.use(errorHandler);
  return app;
}

async function getJson(app: express.Express, path: string): Promise<{ status: number; body: any }> {
  const server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`);
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}

describe("Campaign Review Endpoints — PostgreSQL 16 Integration", () => {
  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM "campaign_review_recipient_steps"`;
    await prisma.$executeRaw`DELETE FROM "campaign_review_recipients"`;
    await prisma.$executeRaw`DELETE FROM "campaign_review_snapshots"`;
    await prisma.campaignSequenceStep.deleteMany({});
    await prisma.campaignTemplate.deleteMany({});
    await prisma.campaign.deleteMany({});
    await prisma.listMembership.deleteMany({});
    await prisma.suppressionEntry.deleteMany({});
    await prisma.contact.deleteMany({});
    await prisma.contactList.deleteMany({});
    await prisma.template.deleteMany({});
  });

  async function seedUser(
    email: string,
    role: "FOUNDER" | "FOUNDER_OFFICE" | "EMPLOYEE"
  ) {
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

  async function seedFixture() {
    const owner = await seedUser("emp-owner-rv@focusrealm.test", "EMPLOYEE");
    const otherEmp = await seedUser("emp-other-rv@focusrealm.test", "EMPLOYEE");
    const founderOffice = await seedUser("fo-rv@focusrealm.test", "FOUNDER_OFFICE");
    const founder = await seedUser("founder-rv@focusrealm.test", "FOUNDER");

    // Private employee-owned list submitted with campaign
    const submittedList = await prisma.contactList.create({
      data: {
        name: "Private Hotel List",
        isShared: false,
        createdById: owner.id,
      },
    });

    // Unrelated private list that must never appear
    const unrelatedList = await prisma.contactList.create({
      data: {
        name: "Unrelated Secret List",
        isShared: false,
        createdById: otherEmp.id,
      },
    });

    const cReady = await prisma.contact.create({
      data: {
        email: "ajit@panjiminn.in",
        firstName: "Ajit",
        lastName: "Sukhija",
        company: "Panjim Inn",
      },
    });
    const cFallback = await prisma.contact.create({
      data: {
        email: "info@seaview.in",
        firstName: "   ", // whitespace-only must be treated as missing/fallback
        company: "Sea View",
      },
    });
    const cMissing = await prisma.contact.create({
      data: {
        email: "missing@bayhotel.in",
        firstName: null,
        company: "Bay Hotel",
      },
    });
    const cUnrelated = await prisma.contact.create({
      data: {
        email: "secret@unrelated.in",
        firstName: "Secret",
        company: "Other Co",
      },
    });

    await prisma.listMembership.createMany({
      data: [
        { contactId: cReady.id, contactListId: submittedList.id },
        { contactId: cFallback.id, contactListId: submittedList.id },
        { contactId: cMissing.id, contactListId: submittedList.id },
        { contactId: cUnrelated.id, contactListId: unrelatedList.id },
      ],
    });

    await prisma.suppressionEntry.create({
      data: { email: cMissing.email, reason: "MANUAL", source: "test" },
    });

    // Private PERSONAL and CAMPAIGN-scoped templates owned by the employee
    const mainTpl = await prisma.template.create({
      data: {
        name: `RV Main ${Date.now()}`,
        scope: "PERSONAL",
        createdById: owner.id,
        subject: "Quick note for {{company}}",
        bodyHtml: "<p>{{greetingLine}}</p><p>Hello {{firstName}},</p>",
      },
    });
    const followUpTpl = await prisma.template.create({
      data: {
        name: `RV Followup ${Date.now()}`,
        scope: "CAMPAIGN",
        createdById: owner.id,
        subject: "Following up — {{company}}",
        bodyHtml: "<p>Hi {{firstName|there}}, checking in.</p>",
      },
    });

    const campaign = await prisma.campaign.create({
      data: {
        name: `RV Campaign ${Date.now()}`,
        status: "PENDING_APPROVAL",
        templateId: mainTpl.id,
        contactListId: submittedList.id,
        createdById: owner.id,
        fromName: "FocusRealm",
        sequenceSteps: {
          create: [
            { stepIndex: 0, templateId: mainTpl.id, delayDays: 0, purpose: "Initial outreach" },
            { stepIndex: 1, templateId: followUpTpl.id, delayDays: 2, purpose: "Follow-up 1" },
          ],
        },
        campaignTemplates: {
          create: [{ templateId: mainTpl.id, isFallback: true, priority: 1 }],
        },
      },
    });

    return { owner, otherEmp, founderOffice, founder, campaign, mainTpl, followUpTpl };
  }

  it("enforces reviewer permissions: FOUNDER & FOUNDER_OFFICE allowed, unrelated EMPLOYEE & unauthenticated denied", async () => {
    const { founder, founderOffice, otherEmp, campaign } = await seedFixture();

    const unauth = buildTestApp();
    expect((await getJson(unauth, `/api/campaigns/${campaign.id}/review-audience`)).status).toBe(401);
    expect((await getJson(unauth, `/api/campaigns/${campaign.id}/review-templates`)).status).toBe(401);

    const otherApp = buildTestApp(otherEmp);
    const otherAud = await getJson(otherApp, `/api/campaigns/${campaign.id}/review-audience`);
    const otherTpl = await getJson(otherApp, `/api/campaigns/${campaign.id}/review-templates`);
    expect(otherAud.status).toBe(404);
    expect(otherTpl.status).toBe(404);
    expect(otherAud.body.data).toBeUndefined();
    expect(otherTpl.body.data).toBeUndefined();

    for (const reviewer of [founder, founderOffice]) {
      const app = buildTestApp(reviewer);
      const aud = await getJson(app, `/api/campaigns/${campaign.id}/review-audience`);
      const tpl = await getJson(app, `/api/campaigns/${campaign.id}/review-templates`);
      expect(aud.status).toBe(200);
      expect(tpl.status).toBe(200);
      expect(aud.body.data.audienceName).toBe("Private Hotel List");
      expect(tpl.body.data.templates).toHaveLength(2);
    }
  });

  it("returns accurate audience summary, suppression status, pagination, search, and never leaks unrelated lists", async () => {
    const { founderOffice, campaign } = await seedFixture();
    const app = buildTestApp(founderOffice);

    const all = await getJson(app, `/api/campaigns/${campaign.id}/review-audience?page=1&pageSize=25`);
    expect(all.status).toBe(200);
    const { summary, items } = all.body.data;

    expect(summary.total).toBe(3);
    expect(summary.fullyPersonalized).toBe(1);
    expect(summary.missingRequired).toBe(2);
    expect(summary.suppressed).toBe(1);
    expect(summary.fullyPersonalized + summary.usingFallback + summary.missingRequired).toBe(summary.total);
    expect(items.some((i: any) => i.email === "secret@unrelated.in")).toBe(false);

    // Pagination
    const page1 = await getJson(app, `/api/campaigns/${campaign.id}/review-audience?page=1&pageSize=2`);
    const page2 = await getJson(app, `/api/campaigns/${campaign.id}/review-audience?page=2&pageSize=2`);
    expect(page1.body.data.items).toHaveLength(2);
    expect(page2.body.data.items).toHaveLength(1);

    // Search
    const searchRes = await getJson(app, `/api/campaigns/${campaign.id}/review-audience?search=panjim`);
    expect(searchRes.body.data.items).toHaveLength(1);
    expect(searchRes.body.data.items[0].email).toBe("ajit@panjiminn.in");
    expect(searchRes.body.data.items[0].personalizationStatus).toBe("READY");

    // Filter suppressed
    const supRes = await getJson(app, `/api/campaigns/${campaign.id}/review-audience?filter=suppressed`);
    expect(supRes.body.data.items).toHaveLength(1);
    expect(supRes.body.data.items[0].email).toBe("missing@bayhotel.in");
    expect(supRes.body.data.items[0].suppressed).toBe(true);
  });

  it("returns all PERSONAL and CAMPAIGN-scoped sequence templates with rendered previews", async () => {
    const { founderOffice, campaign, mainTpl, followUpTpl } = await seedFixture();
    const app = buildTestApp(founderOffice);

    const res = await getJson(app, `/api/campaigns/${campaign.id}/review-templates`);
    expect(res.status).toBe(200);
    const tpls = res.body.data.templates;
    expect(tpls).toHaveLength(2);

    const step0 = tpls.find((t: any) => t.id === mainTpl.id);
    const step1 = tpls.find((t: any) => t.id === followUpTpl.id);
    expect(step0.scope).toBe("PERSONAL");
    expect(step0.role).toContain("Step 0 (Main)");
    expect(step0.samplePreview.subject).toBe("Quick note for Panjim Inn");
    expect(step0.samplePreview.html).toContain("Hi Ajit,");

    expect(step1.scope).toBe("CAMPAIGN");
    expect(step1.role).toContain("Follow-up 1");
    expect(step1.samplePreview.subject).toBe("Following up — Panjim Inn");
  });
});

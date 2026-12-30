import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import prisma from "../db.js";
import personsRouter from "../routes/persons.js";
import { errorHandler } from "../middleware/error-handler.js";
import { requireAuth } from "../middleware/session.js";
import * as auditLib from "../lib/audit.js";
import * as sharedAuth from "../../shared/auth.js";
import {
  addPersonEmail,
  linkContactToPerson,
  setPrimaryPersonEmail,
} from "./person-service.js";

function buildTestApp(user?: { id: string; email: string; name: string; role: string; status: string }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (user) (req as any).user = user;
    next();
  });
  app.use("/api/persons", requireAuth, personsRouter);
  app.use(errorHandler);
  return app;
}

async function reqJson(
  app: express.Express,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; body: any }> {
  const server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}

describe("PR #7B — Safe Person & Email Management (PostgreSQL 16)", () => {
  beforeEach(async () => {
    await prisma.auditLog.deleteMany({});
    await prisma.sendEvent.deleteMany({});
    await prisma.send.deleteMany({});
    await prisma.listMembership.deleteMany({});
    await prisma.suppressionEntry.deleteMany({});
    await prisma.contact.deleteMany({});
    await prisma.personEmailAddress.deleteMany({});
    await prisma.person.deleteMany({});
  });

  async function seedUser(overrides?: { email?: string; role?: "FOUNDER" | "FOUNDER_OFFICE" | "EMPLOYEE"; status?: "ACTIVE" | "DISABLED" }) {
    const email = overrides?.email ?? "manager-pr7b@focusrealm.test";
    return prisma.user.upsert({
      where: { email },
      update: { status: overrides?.status ?? "ACTIVE", role: overrides?.role ?? "EMPLOYEE" },
      create: {
        email,
        name: "PR7B Manager",
        role: overrides?.role ?? "EMPLOYEE",
        passwordHash: "not-used",
        status: overrides?.status ?? "ACTIVE",
      },
    });
  }

  it("enforces authentication and contacts.manage permission on all mutation endpoints", async () => {
    const mutationRequests: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "POST", path: "/api/persons", body: { displayName: "Nope" } },
      { method: "PATCH", path: "/api/persons/p1", body: { displayName: "Nope" } },
      { method: "POST", path: "/api/persons/p1/contacts/link", body: { contactId: "c1" } },
      { method: "POST", path: "/api/persons/p1/contacts/unlink", body: { contactId: "c1" } },
      { method: "POST", path: "/api/persons/p1/emails", body: { email: "a@b.com" } },
      { method: "PATCH", path: "/api/persons/p1/emails/e1", body: { type: "ROLE" } },
      { method: "POST", path: "/api/persons/p1/emails/e1/primary" },
    ];

    const unauthApp = buildTestApp();
    for (const r of mutationRequests) {
      const res = await reqJson(unauthApp, r.method, r.path, r.body);
      expect(res.status, `unauth ${r.method} ${r.path}`).toBe(401);
    }

    const disabledUser = await seedUser({ email: "disabled-pr7b@focusrealm.test", status: "DISABLED" });
    const disabledApp = buildTestApp(disabledUser);
    for (const r of mutationRequests) {
      const res = await reqJson(disabledApp, r.method, r.path, r.body);
      expect(res.status, `disabled ${r.method} ${r.path}`).toBe(403);
    }
  });

  it("creates a Person with initial email and contact link atomically, rejecting duplicates cleanly", async () => {
    const user = await seedUser();
    const app = buildTestApp(user);

    const contact = await prisma.contact.create({
      data: { email: "asha@seaside.com", firstName: "Asha", lastName: "Mehta", company: "Seaside Hotels" },
    });

    const created = await reqJson(app, "POST", "/api/persons", {
      displayName: "Asha Mehta",
      firstName: "Asha",
      lastName: "Mehta",
      company: "Seaside Hotels",
      primaryEmail: { email: "ASHA@SEASIDE.COM", type: "WORK" },
      contactId: contact.id,
    });
    expect(created.status).toBe(201);
    expect(created.body.data.createdById).toBe(user.id);
    expect(created.body.data.emailAddresses).toHaveLength(1);
    expect(created.body.data.emailAddresses[0].email).toBe("asha@seaside.com");
    expect(created.body.data.emailAddresses[0].isPrimary).toBe(true);
    expect(created.body.data.contacts.map((c: any) => c.id)).toEqual([contact.id]);

    const logs = await prisma.auditLog.findMany({ where: { action: "person.created" } });
    expect(logs).toHaveLength(1);
    expect(logs[0].userId).toBe(user.id);
    expect(logs[0].entityId).toBe(created.body.data.id);

    // Reject duplicate email (case-insensitive) without creating an orphan Person
    const dupEmail = await reqJson(app, "POST", "/api/persons", {
      displayName: "Duplicate Email",
      primaryEmail: { email: "Asha@Seaside.com", type: "WORK" },
    });
    expect(dupEmail.status).toBe(409);
    expect(dupEmail.body.error.code).toBe("EMAIL_ALREADY_ASSIGNED");
    expect(await prisma.person.count()).toBe(1);

    // Reject already-linked contact without creating an orphan Person
    const alreadyLinked = await reqJson(app, "POST", "/api/persons", {
      displayName: "Already Linked",
      contactId: contact.id,
    });
    expect(alreadyLinked.status).toBe(409);
    expect(alreadyLinked.body.error.code).toBe("CONTACT_ALREADY_LINKED");
    expect(await prisma.person.count()).toBe(1);
  });

  it("updates Person identity fields with audit log without modifying Contact fields", async () => {
    const user = await seedUser();
    const app = buildTestApp(user);

    const person = await prisma.person.create({
      data: { displayName: "Old Name", company: "Old Co" },
    });
    const contact = await prisma.contact.create({
      data: { email: "old@co.com", firstName: "ContactName", company: "ContactCo", personId: person.id },
    });

    const res = await reqJson(app, "PATCH", `/api/persons/${person.id}`, {
      displayName: "New Name",
      notes: "Updated notes",
    });
    expect(res.status).toBe(200);
    expect(res.body.data.displayName).toBe("New Name");
    expect(res.body.data.notes).toBe("Updated notes");

    const freshContact = await prisma.contact.findUnique({ where: { id: contact.id } });
    expect(freshContact?.firstName).toBe("ContactName");
    expect(freshContact?.company).toBe("ContactCo");

    const auditLogs = await prisma.auditLog.findMany({ where: { action: "person.updated", entityId: person.id } });
    expect(auditLogs).toHaveLength(1);
  });

  it("links and unlinks contacts safely, prevents cross-person reassignment, and preserves contact/suppression", async () => {
    const user = await seedUser();
    const app = buildTestApp(user);

    const p1 = await prisma.person.create({ data: { displayName: "Person 1" } });
    const p2 = await prisma.person.create({ data: { displayName: "Person 2" } });
    const contact = await prisma.contact.create({
      data: { email: "guest@hotel.com", firstName: "Guest", emailVerificationStatus: "VALID" },
    });
    await prisma.suppressionEntry.create({
      data: { email: "guest@hotel.com", reason: "MANUAL", source: "test" },
    });

    // Link to p1
    const link1 = await reqJson(app, "POST", `/api/persons/${p1.id}/contacts/link`, { contactId: contact.id });
    expect(link1.status).toBe(200);
    expect(link1.body.data.contacts.map((c: any) => c.id)).toEqual([contact.id]);

    // Idempotent re-link to p1
    const linkAgain = await reqJson(app, "POST", `/api/persons/${p1.id}/contacts/link`, { contactId: contact.id });
    expect(linkAgain.status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: "person.contact_linked" } })).toBe(1);

    // Attempt to link directly to p2 -> 409 conflict
    const conflict = await reqJson(app, "POST", `/api/persons/${p2.id}/contacts/link`, { contactId: contact.id });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("CONTACT_ALREADY_LINKED");

    // Attempt to unlink from wrong person -> 409 conflict
    const wrongUnlink = await reqJson(app, "POST", `/api/persons/${p2.id}/contacts/unlink`, { contactId: contact.id });
    expect(wrongUnlink.status).toBe(409);
    expect(wrongUnlink.body.error.code).toBe("CONTACT_NOT_LINKED_TO_PERSON");

    // Unlink from p1
    const unlink = await reqJson(app, "POST", `/api/persons/${p1.id}/contacts/unlink`, { contactId: contact.id });
    expect(unlink.status).toBe(200);
    expect(unlink.body.data.contacts).toHaveLength(0);

    // Contact and suppression remain intact
    const freshContact = await prisma.contact.findUnique({ where: { id: contact.id } });
    expect(freshContact?.email).toBe("guest@hotel.com");
    expect(freshContact?.personId).toBeNull();
    expect(freshContact?.emailVerificationStatus).toBe("VALID");
    expect(await prisma.suppressionEntry.count({ where: { email: "guest@hotel.com" } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: "person.contact_unlinked" } })).toBe(1);
  });

  it("adds emails including ROLE type, rejects cross-person CITEXT duplicates, and updates type only", async () => {
    const user = await seedUser();
    const app = buildTestApp(user);

    const p1 = await prisma.person.create({
      data: {
        displayName: "GM One",
        emailAddresses: {
          create: [{ email: "gm1@hotel.com", isPrimary: true, type: "WORK", status: "ACTIVE" }],
        },
      },
    });
    const p2 = await prisma.person.create({ data: { displayName: "GM Two" } });
    const contact = await prisma.contact.create({
      data: { email: "gm1@hotel.com", emailVerificationStatus: "VALID", personId: p1.id },
    });

    // Add ROLE inbox to p1
    const addedRole = await reqJson(app, "POST", `/api/persons/${p1.id}/emails`, {
      email: "RESERVATIONS@Hotel.COM",
      type: "ROLE",
      isPrimary: false,
    });
    expect(addedRole.status).toBe(201);
    const roleEmail = addedRole.body.data.emailAddresses.find((e: any) => e.email === "reservations@hotel.com");
    expect(roleEmail).toBeDefined();
    expect(roleEmail.type).toBe("ROLE");
    expect(roleEmail.status).toBe("UNVERIFIED");

    // Cannot transfer/duplicate email to p2 (case-insensitive)
    const crossDup = await reqJson(app, "POST", `/api/persons/${p2.id}/emails`, {
      email: "Reservations@HOTEL.com",
      type: "WORK",
    });
    expect(crossDup.status).toBe(409);
    expect(crossDup.body.error.code).toBe("EMAIL_ALREADY_ASSIGNED");

    // Update email type only
    const updatedType = await reqJson(app, "PATCH", `/api/persons/${p1.id}/emails/${roleEmail.id}`, {
      type: "OTHER",
    });
    expect(updatedType.status).toBe(200);
    const afterUpdate = updatedType.body.data.emailAddresses.find((e: any) => e.id === roleEmail.id);
    expect(afterUpdate.type).toBe("OTHER");
    expect(afterUpdate.status).toBe("UNVERIFIED");
    expect(afterUpdate.email).toBe("reservations@hotel.com");

    // Contact verification status untouched
    const freshContact = await prisma.contact.findUnique({ where: { id: contact.id } });
    expect(freshContact?.emailVerificationStatus).toBe("VALID");
  });

  it("serializes concurrent primary-email switches with FOR UPDATE so exactly one primary remains", async () => {
    const person = await prisma.person.create({
      data: {
        displayName: "Concurrent Primary",
        emailAddresses: {
          create: [
            { email: "one@hotel.com", isPrimary: true, type: "WORK", status: "ACTIVE" },
            { email: "two@hotel.com", isPrimary: false, type: "WORK", status: "ACTIVE" },
            { email: "three@hotel.com", isPrimary: false, type: "PERSONAL", status: "UNVERIFIED" },
          ],
        },
      },
      include: { emailAddresses: true },
    });

    const e2 = person.emailAddresses.find((e) => e.email === "two@hotel.com")!;
    const e3 = person.emailAddresses.find((e) => e.email === "three@hotel.com")!;

    const results = await Promise.allSettled([
      setPrimaryPersonEmail(null, person.id, e2.id),
      setPrimaryPersonEmail(null, person.id, e3.id),
      setPrimaryPersonEmail(null, person.id, e2.id),
    ]);

    expect(results.every((r) => r.status === "fulfilled")).toBe(true);

    const primaries = await prisma.personEmailAddress.findMany({
      where: { personId: person.id, isPrimary: true },
    });
    expect(primaries).toHaveLength(1);
    expect([e2.id, e3.id]).toContain(primaries[0].id);
  });

  it("serializes concurrent contact links so only one Person wins and the other gets 409", async () => {
    const p1 = await prisma.person.create({ data: { displayName: "Race 1" } });
    const p2 = await prisma.person.create({ data: { displayName: "Race 2" } });
    const contact = await prisma.contact.create({ data: { email: "race@hotel.com" } });

    const results = await Promise.allSettled([
      linkContactToPerson(null, p1.id, contact.id),
      linkContactToPerson(null, p2.id, contact.id),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason.statusCode).toBe(409);
    expect(rejected[0].reason.code).toBe("CONTACT_ALREADY_LINKED");
  });

  it("skips update and audit on no-op PATCH requests without changing updatedAt", async () => {
    const user = await seedUser();
    const app = buildTestApp(user);

    const person = await prisma.person.create({
      data: { displayName: "Same Name", company: "Same Co", notes: "Same Notes" },
    });

    const first = await reqJson(app, "PATCH", `/api/persons/${person.id}`, {
      displayName: "Same Name",
      company: "Same Co",
      notes: "Same Notes",
    });
    expect(first.status).toBe(200);
    expect(first.body.data.updatedAt).toBe(person.updatedAt.toISOString());
    expect(await prisma.auditLog.count({ where: { action: "person.updated", entityId: person.id } })).toBe(0);

    // Real change creates exactly one audit record
    const changed = await reqJson(app, "PATCH", `/api/persons/${person.id}`, { notes: "Changed" });
    expect(changed.status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: "person.updated", entityId: person.id } })).toBe(1);

    // Repeating the same change is a no-op
    const repeated = await reqJson(app, "PATCH", `/api/persons/${person.id}`, { notes: "Changed" });
    expect(repeated.status).toBe(200);
    expect(repeated.body.data.updatedAt).toBe(changed.body.data.updatedAt);
    expect(await prisma.auditLog.count({ where: { action: "person.updated", entityId: person.id } })).toBe(1);
  });

  it("enforces ROLE email primary policy across create, add, update, and setPrimary and masks audit emails", async () => {
    const user = await seedUser();
    const app = buildTestApp(user);

    // Cannot create Person with ROLE as primaryEmail
    const badCreate = await reqJson(app, "POST", "/api/persons", {
      displayName: "Role Desk",
      primaryEmail: { email: "info@hotel.com", type: "ROLE" },
    });
    expect(badCreate.status).toBe(400);
    expect(badCreate.body.error.code).toBe("ROLE_EMAIL_CANNOT_BE_PRIMARY");

    const person = await prisma.person.create({
      data: {
        displayName: "Desk Owner",
        emailAddresses: {
          create: [
            { email: "owner@hotel.com", isPrimary: true, type: "WORK", status: "ACTIVE" },
            { email: "desk@hotel.com", isPrimary: false, type: "ROLE", status: "UNVERIFIED" },
          ],
        },
      },
      include: { emailAddresses: true },
    });
    const primaryWork = person.emailAddresses.find((e) => e.email === "owner@hotel.com")!;
    const roleEmail = person.emailAddresses.find((e) => e.email === "desk@hotel.com")!;

    // Cannot add ROLE as primary
    const badAdd = await reqJson(app, "POST", `/api/persons/${person.id}/emails`, {
      email: "sales@hotel.com",
      type: "ROLE",
      isPrimary: true,
    });
    expect(badAdd.status).toBe(400);
    expect(badAdd.body.error.code).toBe("ROLE_EMAIL_CANNOT_BE_PRIMARY");

    // Cannot promote ROLE to primary
    const badPromote = await reqJson(app, "POST", `/api/persons/${person.id}/emails/${roleEmail.id}/primary`);
    expect(badPromote.status).toBe(400);
    expect(badPromote.body.error.code).toBe("ROLE_EMAIL_CANNOT_BE_PRIMARY");

    // Cannot demote existing primary type to ROLE
    const badUpdateType = await reqJson(app, "PATCH", `/api/persons/${person.id}/emails/${primaryWork.id}`, {
      type: "ROLE",
    });
    expect(badUpdateType.status).toBe(400);
    expect(badUpdateType.body.error.code).toBe("ROLE_EMAIL_CANNOT_BE_PRIMARY");

    // Allowed: add secondary ROLE email; verify audit metadata masks email
    const okAdd = await reqJson(app, "POST", `/api/persons/${person.id}/emails`, {
      email: "concierge@hotel.com",
      type: "ROLE",
      isPrimary: false,
    });
    expect(okAdd.status).toBe(201);
    const log = await prisma.auditLog.findFirst({ where: { action: "person.email_added" } });
    expect(log).toBeTruthy();
    const meta = log!.metadata as Record<string, unknown>;
    expect(meta.email).toBeUndefined();
    expect(meta.emailMasked).toBe("c***@hotel.com");
  });

  it("A. rolls back mutation and audit entry atomically when audit write fails", async () => {
    const user = await seedUser();
    const app = buildTestApp(user);
    const person = await prisma.person.create({ data: { displayName: "Original", notes: "Keep" } });

    const spy = vi.spyOn(auditLib, "audit").mockRejectedValueOnce(new Error("simulated audit failure"));
    try {
      const res = await reqJson(app, "PATCH", `/api/persons/${person.id}`, { displayName: "ShouldRollback" });
      expect(res.status).toBe(500);
    } finally {
      spy.mockRestore();
    }

    const fresh = await prisma.person.findUnique({ where: { id: person.id } });
    expect(fresh?.displayName).toBe("Original");
    expect(await prisma.auditLog.count({ where: { action: "person.updated", entityId: person.id } })).toBe(0);
  });

  it("B. rejects an authenticated active user lacking contacts.manage with 403 on every mutation route", async () => {
    const user = await seedUser();
    const app = buildTestApp(user);

    const mutationRequests: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "POST", path: "/api/persons", body: { displayName: "Blocked" } },
      { method: "PATCH", path: "/api/persons/p1", body: { displayName: "Blocked" } },
      { method: "POST", path: "/api/persons/p1/contacts/link", body: { contactId: "c1" } },
      { method: "POST", path: "/api/persons/p1/contacts/unlink", body: { contactId: "c1" } },
      { method: "POST", path: "/api/persons/p1/emails", body: { email: "blocked@hotel.com" } },
      { method: "PATCH", path: "/api/persons/p1/emails/e1", body: { type: "WORK" } },
      { method: "POST", path: "/api/persons/p1/emails/e1/primary" },
    ];

    const spy = vi.spyOn(sharedAuth, "canAct").mockReturnValue(false);
    try {
      for (const r of mutationRequests) {
        const res = await reqJson(app, r.method, r.path, r.body);
        expect(res.status, `${r.method} ${r.path}`).toBe(403);
        expect(res.body.error.code, `${r.method} ${r.path}`).toBe("PERMISSION_DENIED");
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("C. allows only one winner when adding the same normalized email concurrently for different Persons", async () => {
    const p1 = await prisma.person.create({ data: { displayName: "Dup 1" } });
    const p2 = await prisma.person.create({ data: { displayName: "Dup 2" } });

    const results = await Promise.allSettled([
      addPersonEmail(null, p1.id, { email: "Shared.Target@Hotel.COM", type: "WORK", isPrimary: false }),
      addPersonEmail(null, p2.id, { email: "shared.target@hotel.com", type: "WORK", isPrimary: false }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason.statusCode).toBe(409);
    expect(rejected[0].reason.code).toBe("EMAIL_ALREADY_ASSIGNED");
    expect(await prisma.personEmailAddress.count({ where: { email: "shared.target@hotel.com" } })).toBe(1);
  });

  it("D. preserves exactly one primary email when add(isPrimary:true) races against setPrimary", async () => {
    const person = await prisma.person.create({
      data: {
        displayName: "Primary Race",
        emailAddresses: {
          create: [
            { email: "p-initial@hotel.com", isPrimary: true, type: "WORK", status: "ACTIVE" },
            { email: "p-existing@hotel.com", isPrimary: false, type: "WORK", status: "ACTIVE" },
          ],
        },
      },
      include: { emailAddresses: true },
    });
    const existingSecondary = person.emailAddresses.find((e) => e.email === "p-existing@hotel.com")!;

    const results = await Promise.allSettled([
      addPersonEmail(null, person.id, { email: "p-new@hotel.com", type: "PERSONAL", isPrimary: true }),
      setPrimaryPersonEmail(null, person.id, existingSecondary.id),
    ]);

    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    const primaries = await prisma.personEmailAddress.findMany({
      where: { personId: person.id, isPrimary: true },
    });
    expect(primaries).toHaveLength(1);
  });

  it("E. preserves Send, Conversation, CampaignRecipientState, SuppressionEntry, and Screening records on link/unlink", async () => {
    const user = await seedUser();
    const app = buildTestApp(user);

    const template = await prisma.template.create({
      data: {
        name: `PR7B Preserve Tpl ${Date.now()}`,
        subject: "Hello",
        bodyHtml: "<p>Hi</p>",
      },
    });
    const list = await prisma.contactList.create({
      data: { name: `PR7B Preserve List ${Date.now()}` },
    });
    const campaign = await prisma.campaign.create({
      data: {
        name: `PR7B Preserve Camp ${Date.now()}`,
        templateId: template.id,
        contactListId: list.id,
        fromName: "FocusRealm",
        status: "SENDING",
      },
    });
    const contact = await prisma.contact.create({
      data: { email: "history@hotel.com", firstName: "History", emailVerificationStatus: "VALID" },
    });
    const send = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        status: "SENT",
        sentAt: new Date(),
        subject: "Hello",
        html: "<p>Hi</p>",
        text: "Hi",
        messageId: `<pr7b-${Date.now()}@focusrealm.test>`,
      },
    });
    const recipientState = await prisma.campaignRecipientState.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        state: "INITIAL_SENT",
      },
    });
    const conversation = await prisma.conversation.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        recipientEmail: contact.email,
        subject: "Hello",
        status: "WAITING_FOR_CONTACT",
      },
    });
    const suppression = await prisma.suppressionEntry.create({
      data: { email: contact.email, reason: "MANUAL", source: "pr7b-test" },
    });
    const screening = await prisma.campaignRecipientScreening.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        severity: "WARN",
        category: "PREVIOUSLY_CONTACTED",
        reason: "Contacted in an earlier campaign",
        evidenceHash: `hash-${Date.now()}`,
        campaignPurpose: "CUSTOMER_OUTREACH",
      },
    });
    const person = await prisma.person.create({ data: { displayName: "History Person" } });

    expect((await reqJson(app, "POST", `/api/persons/${person.id}/contacts/link`, { contactId: contact.id })).status).toBe(200);
    expect((await reqJson(app, "POST", `/api/persons/${person.id}/contacts/unlink`, { contactId: contact.id })).status).toBe(200);

    const afterSend = await prisma.send.findUnique({ where: { id: send.id } });
    expect(afterSend?.contactId).toBe(contact.id);
    expect(afterSend?.email).toBe("history@hotel.com");

    const afterState = await prisma.campaignRecipientState.findUnique({ where: { id: recipientState.id } });
    expect(afterState?.campaignId).toBe(campaign.id);
    expect(afterState?.contactId).toBe(contact.id);
    expect(afterState?.email).toBe("history@hotel.com");
    expect(afterState?.state).toBe("INITIAL_SENT");

    const afterConversation = await prisma.conversation.findUnique({ where: { id: conversation.id } });
    expect(afterConversation?.contactId).toBe(contact.id);
    expect(afterConversation?.recipientEmail).toBe("history@hotel.com");
    expect(afterConversation?.status).toBe("WAITING_FOR_CONTACT");

    const afterSuppression = await prisma.suppressionEntry.findUnique({ where: { id: suppression.id } });
    expect(afterSuppression?.email).toBe("history@hotel.com");
    expect(afterSuppression?.reason).toBe("MANUAL");

    const afterScreening = await prisma.campaignRecipientScreening.findUnique({ where: { id: screening.id } });
    expect(afterScreening?.campaignId).toBe(campaign.id);
    expect(afterScreening?.contactId).toBe(contact.id);
    expect(afterScreening?.email).toBe("history@hotel.com");
    expect(afterScreening?.severity).toBe("WARN");

    // Clean up campaign records so beforeEach stays isolated
    await prisma.campaignRecipientScreening.deleteMany({ where: { campaignId: campaign.id } });
    await prisma.conversation.deleteMany({ where: { campaignId: campaign.id } });
    await prisma.campaignRecipientState.deleteMany({ where: { campaignId: campaign.id } });
    await prisma.send.deleteMany({ where: { campaignId: campaign.id } });
    await prisma.campaign.deleteMany({ where: { id: campaign.id } });
    await prisma.contactList.deleteMany({ where: { id: list.id } });
    await prisma.template.deleteMany({ where: { id: template.id } });
  });
});

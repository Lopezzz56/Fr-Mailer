import { describe, it, expect, beforeEach } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import prisma from "../db.js";
import personsRouter from "../routes/persons.js";
import contactsRouter from "../routes/contacts.js";
import { errorHandler } from "../middleware/error-handler.js";
import { requireAuth } from "../middleware/session.js";

function buildTestApp(user?: { id: string; email: string; name: string; role: string; status: string }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (user) (req as any).user = user;
    next();
  });
  app.use("/api/persons", requireAuth, personsRouter);
  app.use("/api/contacts", requireAuth, contactsRouter);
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

describe("PR #7A — Person Identity Read APIs & Contact DTO Extension (PostgreSQL 16)", () => {
  beforeEach(async () => {
    await prisma.sendEvent.deleteMany({});
    await prisma.send.deleteMany({});
    await prisma.listMembership.deleteMany({});
    await prisma.contact.deleteMany({});
    await prisma.personEmailAddress.deleteMany({});
    await prisma.person.deleteMany({});
  });

  async function seedUser() {
    return prisma.user.upsert({
      where: { email: "reader-pr7a@focusrealm.test" },
      update: {},
      create: {
        email: "reader-pr7a@focusrealm.test",
        name: "PR7A Reader",
        role: "EMPLOYEE",
        passwordHash: "not-used",
        status: "ACTIVE",
      },
    });
  }

  it("rejects unauthenticated requests to /api/persons with 401", async () => {
    const app = buildTestApp();
    const listRes = await getJson(app, "/api/persons");
    expect(listRes.status).toBe(401);
    const detailRes = await getJson(app, "/api/persons/nonexistent");
    expect(detailRes.status).toBe(401);
  });

  it("lists, paginates, and searches Person records by displayName, company, and secondary email", async () => {
    const user = await seedUser();
    const app = buildTestApp(user);

    await prisma.person.create({
      data: {
        displayName: "Asha Mehta",
        firstName: "Asha",
        lastName: "Mehta",
        company: "Seaside Hotels",
        title: "GM",
        emailAddresses: {
          create: [
            { email: "asha@seaside.com", isPrimary: true, type: "WORK", status: "ACTIVE" },
            { email: "asha.personal@gmail.com", isPrimary: false, type: "PERSONAL", status: "UNVERIFIED" },
          ],
        },
      },
    });
    await prisma.person.create({
      data: {
        displayName: "Rohan Verma",
        firstName: "Rohan",
        lastName: "Verma",
        company: "Mountain Resorts",
        emailAddresses: {
          create: [{ email: "rohan@mountain.com", isPrimary: true, type: "WORK", status: "ACTIVE" }],
        },
      },
    });

    const all = await getJson(app, "/api/persons?page=1&pageSize=10");
    expect(all.status).toBe(200);
    expect(all.body.data).toHaveLength(2);
    expect(all.body.pagination.total).toBe(2);

    const bySecondary = await getJson(app, "/api/persons?search=asha.personal");
    expect(bySecondary.status).toBe(200);
    expect(bySecondary.body.data).toHaveLength(1);
    expect(bySecondary.body.data[0].displayName).toBe("Asha Mehta");
    expect(bySecondary.body.data[0].emailCount).toBe(2);
    expect(bySecondary.body.data[0].contactCount).toBe(0);

    const byCompany = await getJson(app, "/api/persons?search=mountain");
    expect(byCompany.status).toBe(200);
    expect(byCompany.body.data).toHaveLength(1);
    expect(byCompany.body.data[0].company).toBe("Mountain Resorts");
  });

  it("returns full PersonDetailDto with primary-first emails and linked contacts, and 404 for unknown ID", async () => {
    const user = await seedUser();
    const app = buildTestApp(user);

    const person = await prisma.person.create({
      data: {
        displayName: "Ajay Bakaya",
        company: "Sarovar",
        notes: "Key advisory lead",
        emailAddresses: {
          create: [
            { email: "z.secondary@sarovar.com", isPrimary: false, type: "ROLE", status: "UNVERIFIED" },
            { email: "a.primary@sarovar.com", isPrimary: true, type: "WORK", status: "ACTIVE" },
          ],
        },
      },
    });
    const c1 = await prisma.contact.create({
      data: { email: "a.primary@sarovar.com", firstName: "Ajay", company: "Sarovar", personId: person.id },
    });

    const detail = await getJson(app, `/api/persons/${person.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.id).toBe(person.id);
    expect(detail.body.data.notes).toBe("Key advisory lead");
    expect(detail.body.data.emailAddresses[0].email).toBe("a.primary@sarovar.com");
    expect(detail.body.data.emailAddresses[0].isPrimary).toBe(true);
    expect(detail.body.data.emailAddresses[1].email).toBe("z.secondary@sarovar.com");
    expect(detail.body.data.contacts.map((c: any) => c.id)).toEqual([c1.id]);

    const missing = await getJson(app, "/api/persons/does-not-exist-id");
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("PERSON_NOT_FOUND");
  });

  it("exposes personId, person summary, and linkedEmails on GET /api/contacts and GET /api/contacts/:id without breaking legacy contacts", async () => {
    const user = await seedUser();
    const app = buildTestApp(user);

    const person = await prisma.person.create({
      data: {
        displayName: "Maya Rao",
        company: "Royal Orchid",
        emailAddresses: {
          create: [
            { email: "maya@royalorchid.com", isPrimary: true, type: "WORK", status: "ACTIVE" },
            { email: "maya.alt@gmail.com", isPrimary: false, type: "PERSONAL", status: "UNVERIFIED" },
          ],
        },
      },
    });
    const linked = await prisma.contact.create({
      data: { email: "maya@royalorchid.com", firstName: "Maya", company: "Royal Orchid", personId: person.id },
    });
    const unlinked = await prisma.contact.create({
      data: { email: "unlinked@hotel.com", firstName: "Solo" },
    });

    const listRes = await getJson(app, "/api/contacts?page=1&pageSize=25");
    expect(listRes.status).toBe(200);
    const linkedDto = listRes.body.data.find((d: any) => d.id === linked.id);
    const unlinkedDto = listRes.body.data.find((d: any) => d.id === unlinked.id);

    expect(linkedDto.personId).toBe(person.id);
    expect(linkedDto.person.emailCount).toBe(2);
    // List endpoint uses lightweight summary include — does not load full emailAddresses array
    expect(linkedDto.linkedEmails).toBeUndefined();

    expect(unlinkedDto.personId).toBeNull();
    expect(unlinkedDto.person).toBeNull();
    expect(unlinkedDto.linkedEmails).toEqual([]);

    const detailRes = await getJson(app, `/api/contacts/${linked.id}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.personId).toBe(person.id);
    expect(detailRes.body.data.linkedEmails).toHaveLength(2);
    expect(detailRes.body.data.linkedEmails[0].isPrimary).toBe(true);
  });
});

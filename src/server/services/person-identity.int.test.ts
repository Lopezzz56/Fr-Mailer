import { describe, it, expect, beforeEach } from "vitest";
import prisma from "../db.js";

describe("PR #5 Phase 1 — Person Identity & Multiple Email Addresses (PostgreSQL Integration)", () => {
  beforeEach(async () => {
    await prisma.sendEvent.deleteMany({});
    await prisma.send.deleteMany({});
    await prisma.listMembership.deleteMany({});
    await prisma.contact.deleteMany({});
    await prisma.personEmailAddress.deleteMany({});
    await prisma.person.deleteMany({});
  });

  it("supports multiple email addresses (primary + secondary) belonging to one Person", async () => {
    const person = await prisma.person.create({
      data: {
        displayName: "Asha Mehta",
        firstName: "Asha",
        lastName: "Mehta",
        company: "Seaside Hotels",
        title: "General Manager",
        emailAddresses: {
          create: [
            { email: "asha@seaside.com", isPrimary: true, type: "WORK", status: "ACTIVE" },
            { email: "asha.mehta@gmail.com", isPrimary: false, type: "PERSONAL", status: "UNVERIFIED" },
            { email: "gm@seaside.com", isPrimary: false, type: "ROLE", status: "ACTIVE" },
          ],
        },
      },
      include: { emailAddresses: { orderBy: { isPrimary: "desc" } } },
    });

    expect(person.emailAddresses).toHaveLength(3);
    expect(person.emailAddresses.filter((e) => e.isPrimary)).toHaveLength(1);
    expect(person.emailAddresses[0]!.email).toBe("asha@seaside.com");
  });

  it("prevents an email address from belonging to multiple people (case-insensitive CITEXT uniqueness)", async () => {
    const p1 = await prisma.person.create({ data: { displayName: "Person One" } });
    const p2 = await prisma.person.create({ data: { displayName: "Person Two" } });

    await prisma.personEmailAddress.create({
      data: { personId: p1.id, email: "shared@example.com", isPrimary: true, type: "WORK", status: "ACTIVE" },
    });

    await expect(
      prisma.personEmailAddress.create({
        data: { personId: p2.id, email: "SHARED@example.com", isPrimary: true, type: "WORK", status: "ACTIVE" },
      })
    ).rejects.toMatchObject({ code: "P2002" });
  });

  it("allows linking multiple Contact records to one Person without changing Contact.id or Contact.email", async () => {
    const person = await prisma.person.create({ data: { displayName: "Ajay Bakaya", company: "Sarovar" } });
    const c1 = await prisma.contact.create({ data: { email: "ajay@sarovar.com", firstName: "Ajay", company: "Sarovar", personId: person.id } });
    const c2 = await prisma.contact.create({ data: { email: "ajay.office@sarovar.com", firstName: "Ajay", company: "Sarovar", personId: person.id } });

    const fetched = await prisma.person.findUniqueOrThrow({
      where: { id: person.id },
      include: { contacts: { orderBy: { email: "asc" } } },
    });
    expect(fetched.contacts.map((c) => c.id).sort()).toEqual([c1.id, c2.id].sort());
    expect(fetched.contacts.map((c) => c.email).sort()).toEqual(["ajay.office@sarovar.com", "ajay@sarovar.com"]);
  });

  it("backfills 1 Person + 1 primary PersonEmailAddress per Contact without merging same-name contacts", async () => {
    // Two distinct contacts with identical name & company — must NOT be merged!
    const c1 = await prisma.contact.create({
      data: { email: "gm1@samehotel.com", firstName: "John", lastName: "Doe", company: "Same Hotel", emailVerificationStatus: "VALID" },
    });
    const c2 = await prisma.contact.create({
      data: { email: "gm2@samehotel.com", firstName: "John", lastName: "Doe", company: "Same Hotel", emailVerificationStatus: "INVALID" },
    });

    // Run exact backfill SQL from migration (twice to verify idempotency)
    for (let run = 0; run < 2; run++) {
      await runBackfillSql();
    }

    expect(await prisma.person.count()).toBe(2);
    expect(await prisma.personEmailAddress.count()).toBe(2);

    const r1 = await prisma.contact.findUniqueOrThrow({ where: { id: c1.id }, include: { person: { include: { emailAddresses: true } } } });
    const r2 = await prisma.contact.findUniqueOrThrow({ where: { id: c2.id }, include: { person: { include: { emailAddresses: true } } } });

    expect(r1.personId).not.toBe(r2.personId);
    expect(r1.person!.emailAddresses[0]!.status).toBe("ACTIVE");
    expect(r2.person!.emailAddresses[0]!.status).toBe("INVALID");
    expect(r1.person!.emailAddresses[0]!.isPrimary).toBe(true);
    expect(r2.person!.emailAddresses[0]!.isPrimary).toBe(true);
  });

  it("recovers from partial backfill and refuses to link a Contact without its matching PersonEmailAddress", async () => {
    // A: orphaned Person already exists without PersonEmailAddress (should recover)
    const cRecover = await prisma.contact.create({
      data: { email: "recover@hotel.com", firstName: "Recover", emailVerificationStatus: "VALID" },
    });
    await prisma.person.create({
      data: { id: `prn_${cRecover.id}`, displayName: "Recover" },
    });

    // B: email already owned by a different Person (must NOT link cConflict to prn_<cConflict.id>)
    const otherPerson = await prisma.person.create({ data: { displayName: "Existing Owner" } });
    const cConflict = await prisma.contact.create({
      data: { email: "conflict@hotel.com", firstName: "Conflict", emailVerificationStatus: "VALID" },
    });
    await prisma.personEmailAddress.create({
      data: { personId: otherPerson.id, email: "CONFLICT@hotel.com", isPrimary: true, type: "WORK", status: "ACTIVE" },
    });

    // C: fresh Contact (should backfill cleanly)
    const cFresh = await prisma.contact.create({
      data: { email: "fresh@hotel.com", firstName: "Fresh", emailVerificationStatus: "UNKNOWN" },
    });

    await runBackfillSql();

    const recovered = await prisma.contact.findUniqueOrThrow({
      where: { id: cRecover.id },
      include: { person: { include: { emailAddresses: true } } },
    });
    expect(recovered.personId).toBe(`prn_${cRecover.id}`);
    expect(recovered.person!.emailAddresses).toHaveLength(1);
    expect(recovered.person!.emailAddresses[0]!.email).toBe("recover@hotel.com");

    const conflicted = await prisma.contact.findUniqueOrThrow({ where: { id: cConflict.id } });
    expect(conflicted.personId).toBeNull();

    const fresh = await prisma.contact.findUniqueOrThrow({
      where: { id: cFresh.id },
      include: { person: { include: { emailAddresses: true } } },
    });
    expect(fresh.personId).toBe(`prn_${cFresh.id}`);
    expect(fresh.person!.emailAddresses[0]!.status).toBe("UNVERIFIED");
  });

  it("rejects a second primary email per Person and allows transactional primary-email switching", async () => {
    const person = await prisma.person.create({ data: { displayName: "Switch Test" } });
    const first = await prisma.personEmailAddress.create({
      data: { personId: person.id, email: "first@hotel.com", isPrimary: true, type: "WORK", status: "ACTIVE" },
    });
    const second = await prisma.personEmailAddress.create({
      data: { personId: person.id, email: "second@hotel.com", isPrimary: false, type: "PERSONAL", status: "ACTIVE" },
    });

    // Partial unique index must reject a second primary for the same Person
    await expect(
      prisma.personEmailAddress.create({
        data: { personId: person.id, email: "third@hotel.com", isPrimary: true, type: "ROLE", status: "ACTIVE" },
      })
    ).rejects.toMatchObject({ code: "P2002" });

    // Switching primary inside a transaction (demote old, promote new) succeeds
    await prisma.$transaction([
      prisma.personEmailAddress.update({ where: { id: first.id }, data: { isPrimary: false } }),
      prisma.personEmailAddress.update({ where: { id: second.id }, data: { isPrimary: true } }),
    ]);

    const refreshed = await prisma.personEmailAddress.findMany({
      where: { personId: person.id },
      orderBy: { email: "asc" },
    });
    expect(refreshed.filter((e) => e.isPrimary).map((e) => e.email)).toEqual(["second@hotel.com"]);
  });

  it("deleting a Person does not delete linked Contacts or their Send history (cascades only PersonEmailAddress)", async () => {
    const person = await prisma.person.create({
      data: {
        displayName: "Preserve History",
        emailAddresses: {
          create: [{ email: "preserve@hotel.com", isPrimary: true, type: "WORK", status: "ACTIVE" }],
        },
      },
    });
    const contact = await prisma.contact.create({
      data: { email: "preserve@hotel.com", firstName: "Preserve", personId: person.id },
    });
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const template = await prisma.template.create({
      data: {
        name: `Person Delete Template ${suffix}`,
        subject: "Test",
        bodyHtml: "<p>Test</p>",
        bodyText: "Test",
      },
    });
    const list = await prisma.contactList.create({
      data: { name: `Person Delete List ${suffix}` },
    });
    const campaign = await prisma.campaign.create({
      data: {
        name: `Person Delete Test ${suffix}`,
        status: "DRAFT",
        fromName: "FocusRealm",
        templateId: template.id,
        contactListId: list.id,
      },
    });
    const send = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Test",
        html: "<p>Test</p>",
        text: "Test",
        messageId: `<person-delete-${suffix}@focusrealm.org>`,
        status: "SENT",
        stepIndex: 0,
      },
    });

    await prisma.person.delete({ where: { id: person.id } });

    const remainingContact = await prisma.contact.findUniqueOrThrow({ where: { id: contact.id } });
    expect(remainingContact.personId).toBeNull();
    expect(remainingContact.email).toBe("preserve@hotel.com");

    const remainingSend = await prisma.send.findUniqueOrThrow({ where: { id: send.id } });
    expect(remainingSend.contactId).toBe(contact.id);
    expect(remainingSend.status).toBe("SENT");

    expect(await prisma.personEmailAddress.count({ where: { personId: person.id } })).toBe(0);
    await prisma.send.delete({ where: { id: send.id } });
    await prisma.campaign.delete({ where: { id: campaign.id } });
    await prisma.contactList.delete({ where: { id: list.id } });
    await prisma.template.delete({ where: { id: template.id } });
  });

  it("links Person.createdById to User and sets it to NULL if that User is deleted", async () => {
    const user = await prisma.user.create({
      data: {
        email: `person-owner-${Date.now()}@focusrealm.org`,
        name: "Owner User",
        role: "EMPLOYEE",
        status: "ACTIVE",
      },
    });
    const person = await prisma.person.create({
      data: { displayName: "Owned Person", createdById: user.id },
    });

    expect(person.createdById).toBe(user.id);

    await prisma.user.delete({ where: { id: user.id } });

    const refreshed = await prisma.person.findUniqueOrThrow({ where: { id: person.id } });
    expect(refreshed.createdById).toBeNull();
  });
});

async function runBackfillSql(): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO "persons" ("id", "displayName", "firstName", "lastName", "company", "title", "phone", "createdById", "createdAt", "updatedAt")
    SELECT 'prn_' || c."id", NULLIF(TRIM(COALESCE(c."firstName", '') || ' ' || COALESCE(c."lastName", '')), ''),
           c."firstName", c."lastName", c."company", c."title", c."phone", c."createdById", c."importedAt", NOW()
    FROM "contacts" c WHERE c."personId" IS NULL ON CONFLICT ("id") DO NOTHING;
  `;
  await prisma.$executeRaw`
    INSERT INTO "person_email_addresses" ("id", "personId", "email", "isPrimary", "type", "status", "verifiedAt", "createdAt", "updatedAt")
    SELECT 'pea_' || c."id", 'prn_' || c."id", c."email", true, 'WORK'::"PersonEmailType",
           CASE
             WHEN c."emailVerificationStatus" = 'INVALID' THEN 'INVALID'::"PersonEmailStatus"
             WHEN c."emailVerificationStatus" = 'VALID' THEN 'ACTIVE'::"PersonEmailStatus"
             ELSE 'UNVERIFIED'::"PersonEmailStatus"
           END,
           c."emailVerifiedAt", c."importedAt", NOW()
    FROM "contacts" c WHERE c."personId" IS NULL ON CONFLICT ("email") DO NOTHING;
  `;
  await prisma.$executeRaw`
    UPDATE "contacts" c
    SET "personId" = 'prn_' || c."id"
    WHERE c."personId" IS NULL
      AND EXISTS (SELECT 1 FROM "persons" p WHERE p."id" = 'prn_' || c."id")
      AND EXISTS (
        SELECT 1 FROM "person_email_addresses" pea
        WHERE pea."personId" = 'prn_' || c."id"
          AND pea."email" = c."email"
      );
  `;
}

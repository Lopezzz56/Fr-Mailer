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
        UPDATE "contacts" c SET "personId" = 'prn_' || c."id" WHERE c."personId" IS NULL;
      `;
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
});

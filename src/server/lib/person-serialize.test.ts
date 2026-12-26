import { describe, it, expect, vi, beforeEach } from "vitest";
import prisma from "../db.js";
import {
  toContactDtos,
  toPersonDetailDto,
  toPersonEmailAddressDto,
  toPersonSummaryDto,
} from "./serialize.js";

describe("PR #7A — Person Identity Serializers & ContactDto Backward Compatibility", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(prisma.suppressionEntry, "findMany").mockResolvedValue([]);
  });

  it("serializes Contact without person cleanly (backward compatible)", async () => {
    const now = new Date("2026-12-26T10:00:00.000Z");
    const [dto] = await toContactDtos([
      {
        id: "c-1",
        email: "legacy@hotel.com",
        firstName: "Legacy",
        lastName: "User",
        company: "Hotel",
        title: "GM",
        phone: null,
        customFields: {},
        source: "manual",
        importedAt: now,
        updatedAt: now,
        hotelSegment: null,
        hotelSegmentConfidence: null,
        hotelSegmentStatus: null,
        contactPersona: null,
        contactPersonaConfidence: null,
        contactPersonaStatus: null,
        emailVerificationStatus: "VALID",
        emailVerificationReason: null,
        emailVerifiedAt: now,
        createdById: null,
        personId: null,
        memberships: [],
        person: null,
      } as any,
    ]);

    expect(dto!.personId).toBeNull();
    expect(dto!.person).toBeNull();
    expect(dto!.linkedEmails).toEqual([]);
  });

  it("serializes contact list row with person summary and count without requiring emailAddresses", async () => {
    const now = new Date("2026-12-26T10:00:00.000Z");
    const [dto] = await toContactDtos([
      {
        id: "c-2",
        email: "asha@seaside.com",
        firstName: "Asha",
        lastName: "Mehta",
        company: "Seaside Hotels",
        title: "GM",
        phone: null,
        customFields: {},
        source: "manual",
        importedAt: now,
        updatedAt: now,
        hotelSegment: null,
        hotelSegmentConfidence: null,
        hotelSegmentStatus: null,
        contactPersona: null,
        contactPersonaConfidence: null,
        contactPersonaStatus: null,
        emailVerificationStatus: "VALID",
        emailVerificationReason: null,
        emailVerifiedAt: now,
        createdById: null,
        personId: "p-1",
        memberships: [],
        person: {
          id: "p-1",
          displayName: "Asha Mehta",
          firstName: "Asha",
          lastName: "Mehta",
          company: "Seaside Hotels",
          title: "GM",
          phone: null,
          _count: { contacts: 2, emailAddresses: 3 },
        },
      } as any,
    ]);

    expect(dto!.personId).toBe("p-1");
    expect(dto!.person?.emailCount).toBe(3);
    expect(dto!.linkedEmails).toBeUndefined();
  });

  it("serializes Person summary, detail, and email addresses accurately", async () => {
    const now = new Date("2026-12-26T10:00:00.000Z");
    const emailRow = {
      id: "pea-1",
      personId: "p-1",
      email: "asha@seaside.com",
      isPrimary: true,
      type: "WORK" as const,
      status: "ACTIVE" as const,
      verifiedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    expect(toPersonEmailAddressDto(emailRow)).toEqual({
      id: "pea-1",
      email: "asha@seaside.com",
      isPrimary: true,
      type: "WORK",
      status: "ACTIVE",
      verifiedAt: now.toISOString(),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });

    const summary = toPersonSummaryDto({
      id: "p-1",
      displayName: "Asha Mehta",
      firstName: "Asha",
      lastName: "Mehta",
      company: "Seaside Hotels",
      title: "GM",
      phone: "+91-9999999999",
      _count: { contacts: 2, emailAddresses: 3 },
    });
    expect(summary.emailCount).toBe(3);
    expect(summary.contactCount).toBe(2);

    const detail = toPersonDetailDto({
      id: "p-1",
      displayName: "Asha Mehta",
      firstName: "Asha",
      lastName: "Mehta",
      company: "Seaside Hotels",
      title: "GM",
      phone: "+91-9999999999",
      notes: "VIP",
      createdById: "u-1",
      createdAt: now,
      updatedAt: now,
      emailAddresses: [emailRow],
      contacts: [
        { id: "c-1", email: "asha@seaside.com", firstName: "Asha", lastName: "Mehta", company: "Seaside Hotels", title: "GM" },
      ],
      _count: { contacts: 1, emailAddresses: 1 },
    });
    expect(detail.notes).toBe("VIP");
    expect(detail.emailAddresses).toHaveLength(1);
    expect(detail.contacts).toHaveLength(1);
  });
});

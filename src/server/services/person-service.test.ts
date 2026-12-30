import { describe, it, expect } from "vitest";
import {
  AddPersonEmailSchema,
  CreatePersonSchema,
  LinkContactToPersonSchema,
  UnlinkContactFromPersonSchema,
  UpdatePersonEmailSchema,
  UpdatePersonSchema,
} from "../../shared/types.js";

describe("PR #7B — Person management Zod schemas", () => {
  it("normalizes emails and defaults type to WORK when creating a person with primaryEmail", () => {
    const parsed = CreatePersonSchema.parse({
      displayName: "Asha Mehta",
      company: "Seaside Hotels",
      primaryEmail: { email: "  Asha.Mehta@Seaside.COM " },
    });
    expect(parsed.primaryEmail).toEqual({
      email: "asha.mehta@seaside.com",
      type: "WORK",
    });
  });

  it("accepts all supported PersonEmailType values including ROLE", () => {
    for (const type of ["WORK", "PERSONAL", "ROLE", "OTHER"] as const) {
      const parsed = AddPersonEmailSchema.parse({
        email: `info+${type.toLowerCase()}@hotel.com`,
        type,
        isPrimary: false,
      });
      expect(parsed.type).toBe(type);
      expect(parsed.isPrimary).toBe(false);
    }
  });

  it("rejects invalid emails and empty UpdatePersonSchema payloads", () => {
    expect(AddPersonEmailSchema.safeParse({ email: "not-an-email" }).success).toBe(false);
    expect(UpdatePersonSchema.safeParse({}).success).toBe(false);
    expect(UpdatePersonSchema.safeParse({ company: "New Co" }).success).toBe(true);
  });

  it("validates email metadata updates and contact link/unlink payloads", () => {
    expect(UpdatePersonEmailSchema.parse({ type: "ROLE" })).toEqual({ type: "ROLE" });
    expect(UpdatePersonEmailSchema.safeParse({ type: "UNKNOWN" }).success).toBe(false);
    expect(LinkContactToPersonSchema.safeParse({ contactId: "c123" }).success).toBe(true);
    expect(LinkContactToPersonSchema.safeParse({ contactId: "" }).success).toBe(false);
    expect(UnlinkContactFromPersonSchema.safeParse({ contactId: "c123" }).success).toBe(true);
  });

  it("preserves omitted fields as undefined on UpdatePersonSchema", () => {
    const parsed = UpdatePersonSchema.parse({ notes: "Only notes" });
    expect(parsed.notes).toBe("Only notes");
    expect(parsed.displayName).toBeUndefined();
    expect(parsed.company).toBeUndefined();
  });

  it("masks email addresses for audit metadata privacy", async () => {
    const { maskEmail } = await import("./person-service.js");
    expect(maskEmail("Asha.Mehta@Seaside.COM")).toBe("a***@seaside.com");
    expect(maskEmail("a@seaside.com")).toBe("*@seaside.com");
    expect(maskEmail("invalid")).toBe("***");
  });
});

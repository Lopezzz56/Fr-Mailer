import { describe, it, expect } from "vitest";
import { analyzeRecipientPersonalization } from "./campaign-review-service.js";
import { checkCampaignAccess } from "../routes/campaigns.js";
import type { SessionUser } from "../../shared/auth.js";

describe("Campaign review — analyzeRecipientPersonalization", () => {
  it("marks a recipient as READY when all placeholders resolve from real values", () => {
    const result = analyzeRecipientPersonalization(
      {
        subject: "Quick note for {{company}}",
        bodyHtml: "<p>Hello {{firstName}}, reaching out about {{company}}.</p>",
      },
      {
        email: "ajit@hotel.in",
        firstName: "Ajit",
        lastName: "Sukhija",
        company: "Panjim Inn",
      }
    );
    expect(result.status).toBe("READY");
    expect(result.missingFields).toEqual([]);
    expect(result.fallbackFields).toEqual([]);
    expect(result.unresolvedPlaceholders).toEqual([]);
    expect(result.effectiveGreeting).toBe("Hi Ajit,");
  });

  it("marks a recipient as FALLBACK (never READY) when {{firstName|there}} or {{greetingLine}} uses a fallback", () => {
    const explicitFallback = analyzeRecipientPersonalization(
      {
        subject: "Hello {{company}}",
        bodyHtml: "<p>Hi {{firstName|there}},</p>",
      },
      {
        email: "info@hotel.in",
        firstName: null,
        company: "Panjim Inn",
      }
    );
    expect(explicitFallback.status).toBe("FALLBACK");
    expect(explicitFallback.fallbackFields).toContain("firstName");
    expect(explicitFallback.missingFields).toEqual([]);

    const syntheticGreeting = analyzeRecipientPersonalization(
      {
        subject: "Hello {{company}}",
        bodyHtml: "<p>{{greetingLine}}</p>",
      },
      {
        email: "info@hotel.in",
        firstName: null,
        company: "Panjim Inn",
      }
    );
    expect(syntheticGreeting.status).toBe("FALLBACK");
    expect(syntheticGreeting.fallbackFields).toContain("firstName");
    expect(syntheticGreeting.effectiveGreeting).toBe("Dear Panjim Inn Team,");
  });

  it("marks a recipient as MISSING when a required placeholder has no value and no fallback", () => {
    const result = analyzeRecipientPersonalization(
      {
        subject: "Hello",
        bodyHtml: "<p>Dear {{firstName}},</p>",
      },
      {
        email: "ajit@hotel.in",
        firstName: null,
        company: "Panjim Inn",
      }
    );
    expect(result.status).toBe("MISSING");
    expect(result.missingFields).toEqual(["firstName"]);
    expect(result.effectiveGreeting).toBe("Dear Panjim Inn Team,");
  });
});

describe("Campaign review — authorization boundaries", () => {
  const campaign = { createdById: "emp-owner", collaborators: [] };
  const makeUser = (id: string, role: SessionUser["role"]): SessionUser => ({
    id,
    email: `${id}@focusrealm.org`,
    name: id,
    role,
    status: "ACTIVE",
    canSendWithoutApproval: false,
  });

  it("allows FOUNDER and FOUNDER_OFFICE reviewers to view submitted campaigns", () => {
    expect(checkCampaignAccess(campaign, makeUser("f1", "FOUNDER"), "VIEW")).toBe(true);
    expect(checkCampaignAccess(campaign, makeUser("fo1", "FOUNDER_OFFICE"), "VIEW")).toBe(true);
  });

  it("allows the campaign owner and denies unrelated employees", () => {
    expect(checkCampaignAccess(campaign, makeUser("emp-owner", "EMPLOYEE"), "VIEW")).toBe(true);
    expect(checkCampaignAccess(campaign, makeUser("emp-other", "EMPLOYEE"), "VIEW")).toBe(false);
  });
});

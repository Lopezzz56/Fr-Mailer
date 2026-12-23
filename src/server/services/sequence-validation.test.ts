import { describe, expect, it } from "vitest";
import { selectTemplateForRecipient, type EligibleTemplate } from "./template-selection.js";
import { calculateStepScheduledTime } from "../../shared/scheduling.js";

describe("Sequence Step 0 precedence & Asia/Kolkata scheduling safeguards", () => {
  const templates: EligibleTemplate[] = [
    { id: "t6", name: "Inbound - 6", subject: "Re: Intro", bodyHtml: "<p>Final follow-up</p>", version: 1, isFallback: true },
    { id: "t1", name: "Inbound - 1", subject: "Intro", bodyHtml: "<p>Initial outreach</p>", version: 1, isFallback: false },
    { id: "t2", name: "Inbound - 2", subject: "Re: Intro", bodyHtml: "<p>Follow-up 1</p>", version: 1, isFallback: false },
  ];

  it("uses explicit Step 0 template instead of unrelated isFallback when no targeting rules exist", () => {
    // Mirrors the fix in buildReview(): mark step0 template as fallback & defaultTemplateId
    const step0Id = "t1";
    const effectiveTemplates = templates.map((t) => ({ ...t, isFallback: t.id === step0Id }));
    const res = selectTemplateForRecipient(
      { id: "c1", email: "lead@hotel.com", firstName: "Lead" },
      { templates: effectiveTemplates, rules: [], defaultTemplateId: step0Id }
    );
    expect(res.templateId).toBe("t1");
    expect(res.templateName).toBe("Inbound - 1");
  });

  it("keeps manual override taking precedence over Step 0 default", () => {
    const step0Id = "t1";
    const effectiveTemplates = templates.map((t) => ({ ...t, isFallback: t.id === step0Id }));
    const res = selectTemplateForRecipient(
      { id: "c1", email: "lead@hotel.com", firstName: "Lead" },
      {
        templates: effectiveTemplates,
        rules: [],
        defaultTemplateId: step0Id,
        overrides: { c1: { contactId: "c1", templateId: "t2", reason: "Manual pick" } },
      }
    );
    expect(res.templateId).toBe("t2");
    expect(res.assignmentSource).toBe("OVERRIDE");
  });

  it("schedules morning 10:00 Asia/Kolkata follow-up as 04:30 UTC (never evening)", () => {
    // Base: Wednesday 2026-12-23T13:54:15Z (7:24 PM IST) + 3 business days -> Mon 2026-12-28 10:00 IST (04:30 UTC)
    const scheduled = calculateStepScheduledTime({
      baseDate: new Date("2026-12-23T13:54:15.458Z"),
      delayDays: 3,
      delayBusinessDaysOnly: true,
      preferredTime: "10:00",
      allowedDays: [1, 2, 3, 4, 5],
      timezone: "Asia/Kolkata",
    });
    expect(scheduled.toISOString()).toBe("2026-12-28T04:30:00.000Z");
  });
});

import { describe, it, expect } from "vitest";
import {
  detectCampaignAssignmentMode,
  resolveCampaignTemplateForStep,
  type EligibleTemplate,
  type RecipientProfile,
  type SelectionRule,
  type SequenceStepTemplateEntry,
} from "./template-selection.js";

const makeTpl = (
  id: string,
  name: string,
  subject: string,
  version = 1,
  isFallback = false
): EligibleTemplate => ({
  id,
  name,
  subject,
  bodyHtml: `<p>${name}</p>`,
  bodyText: name,
  version,
  isFallback,
});

const tpl1 = makeTpl("tpl-1", "Inbound - Ria - 23/12 - 1", "Story idea for independent hotels", 1, false);
const tpl2 = makeTpl("tpl-2", "Inbound - Ria - 23/12 - 2", "Story idea for independent hotels", 2, false);
const tpl3 = makeTpl("tpl-3", "Inbound - Ria - 23/12 - 3", "Partner collaboration follow-up", 1, false);
const tpl4 = makeTpl("tpl-4", "Inbound - Ria - 23/12 - 4", "Hiring campus placement note", 1, false);
const tpl5 = makeTpl("tpl-5", "Inbound - Ria - 23/12 - 5", "Luxury resort revenue note", 1, false);
const tpl6 = makeTpl("tpl-6", "Inbound - Ria - 23/12 - 6", "Final hotel follow-up", 3, true); // Misconfigured fallback!

const allTemplates = [tpl6, tpl5, tpl4, tpl3, tpl2, tpl1]; // Intentionally reversed order

const sixStepSequence: SequenceStepTemplateEntry[] = [
  { stepIndex: 0, templateId: tpl1.id, template: tpl1, delayDays: 0 },
  { stepIndex: 1, templateId: tpl2.id, template: tpl2, delayDays: 3 },
  { stepIndex: 2, templateId: tpl3.id, template: tpl3, delayDays: 3 },
  { stepIndex: 3, templateId: tpl4.id, template: tpl4, delayDays: 3 },
  { stepIndex: 4, templateId: tpl5.id, template: tpl5, delayDays: 3 },
  { stepIndex: 5, templateId: tpl6.id, template: tpl6, delayDays: 3 },
];

const recipients: RecipientProfile[] = [
  { id: "c-hotel", email: "gm@seasidehotel.com", company: "Seaside Hotel", title: "General Manager", hotelSegment: "LUXURY" },
  { id: "c-partner", email: "bd@brandpartner.com", company: "Hospitality Partners", title: "Partnership Director", hotelSegment: "CO_PARTNERSHIP" },
  { id: "c-institute", email: "dean@ihmmumbai.edu", company: "IHM Mumbai", title: "Placement Officer", hotelSegment: "INSTITUTE" },
  { id: "c-unknown", email: "editor@theglitz.media", company: "The Glitz", title: "Editor" },
];

describe("Stage 1 — Authoritative Sequence-Only Template Resolution", () => {
  it("reproduces Dec 23 incident: ignores Fallback=Template 6 and vertical keywords; every recipient gets Template 1 at Step 0", () => {
    expect(detectCampaignAssignmentMode([])).toBe("SEQUENCE_ONLY");

    for (const recipient of recipients) {
      const res = resolveCampaignTemplateForStep({
        sequenceStep: 0,
        defaultTemplateId: tpl6.id, // Even if legacy campaign.templateId pointed to Template 6
        defaultTemplate: tpl6,
        eligibleTemplates: allTemplates, // Template 6 marked isFallback=true & first in array
        sequenceSteps: sixStepSequence,
        rules: [],
        recipient,
      });

      expect(res.mode).toBe("SEQUENCE_ONLY");
      expect(res.templateId).toBe(tpl1.id);
      expect(res.templateName).toBe(tpl1.name);
      expect(res.templateVersion).toBe(1);
      expect(res.sequenceStep).toBe(0);
      expect(res.assignmentSource).toBe("SEQUENCE");
      expect(res.ruleId).toBeNull();
      expect(res.explanation).toContain("Main template (Step 0)");
    }
  });

  it("resolves follow-up Steps 1..5 strictly to Templates 2..6 in order regardless of recipient or fallback", () => {
    const expected = [
      { step: 1, tpl: tpl2 },
      { step: 2, tpl: tpl3 },
      { step: 3, tpl: tpl4 },
      { step: 4, tpl: tpl5 },
      { step: 5, tpl: tpl6 },
    ];

    for (const recipient of recipients) {
      for (const { step, tpl } of expected) {
        const res = resolveCampaignTemplateForStep({
          sequenceStep: step,
          defaultTemplateId: tpl1.id,
          defaultTemplate: tpl1,
          eligibleTemplates: allTemplates,
          sequenceSteps: sixStepSequence,
          rules: [],
          recipient,
        });

        expect(res.templateId).toBe(tpl.id);
        expect(res.templateVersion).toBe(tpl.version);
        expect(res.sequenceStep).toBe(step);
        expect(res.assignmentSource).toBe("SEQUENCE");
      }
    }
  });

  it("honors explicit recipient override validated against campaign template set and rejects unknown template IDs", () => {
    const validOverride = resolveCampaignTemplateForStep({
      sequenceStep: 0,
      defaultTemplateId: tpl1.id,
      defaultTemplate: tpl1,
      eligibleTemplates: allTemplates,
      sequenceSteps: sixStepSequence,
      rules: [],
      overrides: {
        "c-hotel": { contactId: "c-hotel", templateId: tpl3.id, reason: "VIP custom pitch" },
      },
      recipient: recipients[0]!,
    });
    expect(validOverride.templateId).toBe(tpl3.id);
    expect(validOverride.assignmentSource).toBe("OVERRIDE");
    expect(validOverride.explanation).toContain("VIP custom pitch");

    expect(() =>
      resolveCampaignTemplateForStep({
        sequenceStep: 0,
        defaultTemplateId: tpl1.id,
        defaultTemplate: tpl1,
        eligibleTemplates: allTemplates,
        sequenceSteps: sixStepSequence,
        rules: [],
        overrides: {
          "c-hotel": { contactId: "c-hotel", templateId: "tpl-external-unknown", reason: "Bad ref" },
        },
        recipient: recipients[0]!,
      })
    ).toThrow(/not part of this campaign/i);
  });

  it("preserves legacy RULE_BASED campaigns when explicit rules exist and falls back for unmatched recipients", () => {
    const rules: SelectionRule[] = [
      { id: "r-1", templateId: tpl5.id, priority: 1, hotelSegment: "LUXURY", description: "Luxury hotels" },
    ];
    expect(detectCampaignAssignmentMode(rules)).toBe("RULE_BASED");

    const matched = resolveCampaignTemplateForStep({
      sequenceStep: 0,
      defaultTemplateId: tpl1.id,
      defaultTemplate: tpl1,
      eligibleTemplates: [tpl1, tpl5],
      sequenceSteps: [],
      rules,
      recipient: recipients[0]!, // LUXURY
    });
    expect(matched.mode).toBe("RULE_BASED");
    expect(matched.templateId).toBe(tpl5.id);
    expect(matched.assignmentSource).toBe("RULE");
    expect(matched.ruleId).toBe("r-1");

    const unmatched = resolveCampaignTemplateForStep({
      sequenceStep: 0,
      defaultTemplateId: tpl1.id,
      defaultTemplate: tpl1,
      eligibleTemplates: [tpl1, tpl5],
      sequenceSteps: [],
      rules,
      recipient: recipients[3]!, // No segment
    });
    expect(unmatched.mode).toBe("RULE_BASED");
    expect(unmatched.templateId).toBe(tpl1.id);
    expect(unmatched.assignmentSource).toBe("FALLBACK");
  });

  it("fails explicitly on sequence gaps, missing step templates, and missing Step 0 template references", () => {
    // Missing Step 2 in sequence
    const gappedSequence = sixStepSequence.filter((s) => s.stepIndex !== 2);
    expect(() =>
      resolveCampaignTemplateForStep({
        sequenceStep: 2,
        defaultTemplateId: tpl1.id,
        defaultTemplate: tpl1,
        eligibleTemplates: allTemplates,
        sequenceSteps: gappedSequence,
        rules: [],
      })
    ).toThrow(/Missing sequence step configuration for Step 2/i);

    // Step 0 references an invalid templateId
    expect(() =>
      resolveCampaignTemplateForStep({
        sequenceStep: 0,
        defaultTemplateId: tpl1.id,
        defaultTemplate: tpl1,
        eligibleTemplates: allTemplates,
        sequenceSteps: [{ stepIndex: 0, templateId: "tpl-does-not-exist", template: null }],
        rules: [],
      })
    ).toThrow(/Missing template 'tpl-does-not-exist' for sequence Step 0/i);

    // Step 3 references an invalid templateId
    expect(() =>
      resolveCampaignTemplateForStep({
        sequenceStep: 3,
        defaultTemplateId: tpl1.id,
        defaultTemplate: tpl1,
        eligibleTemplates: allTemplates,
        sequenceSteps: [{ stepIndex: 3, templateId: "tpl-missing-3", template: null }],
        rules: [],
      })
    ).toThrow(/Missing template 'tpl-missing-3' for sequence Step 3/i);
  });

  it("uses identical resolver output across preview/simulate/review/test-send when given no recipient override", () => {
    const baseline = resolveCampaignTemplateForStep({
      sequenceStep: 0,
      defaultTemplateId: tpl1.id,
      defaultTemplate: tpl1,
      eligibleTemplates: allTemplates,
      sequenceSteps: sixStepSequence,
      rules: [],
      recipient: null, // e.g. test send without specific contact
    });

    for (const recipient of recipients) {
      const perRecipient = resolveCampaignTemplateForStep({
        sequenceStep: 0,
        defaultTemplateId: tpl1.id,
        defaultTemplate: tpl1,
        eligibleTemplates: allTemplates,
        sequenceSteps: sixStepSequence,
        rules: [],
        recipient,
      });
      expect(perRecipient.templateId).toBe(baseline.templateId);
      expect(perRecipient.templateVersion).toBe(baseline.templateVersion);
      expect(perRecipient.assignmentSource).toBe(baseline.assignmentSource);
      expect(perRecipient.sequenceStep).toBe(baseline.sequenceStep);
    }
  });
});

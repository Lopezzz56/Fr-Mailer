import { describe, expect, it } from "vitest";
import {
  isValidSnapshotDeliverySettings,
} from "./campaign-service.js";
import {
  assertValidSnapshotTransition,
  buildSnapshotRecipientRow,
  canonicalJson,
  computeConfigFingerprint,
  computeRecipientDigest,
  computeSnapshotHash,
  computeStepDigest,
  extractReferencedCustomFieldKeys,
  isValidSnapshotTransition,
  pickReferencedCustomFields,
  type SnapshotConfigInput,
} from "./campaign-review-snapshot.js";

function makeBaseInput(): SnapshotConfigInput {
  return {
    campaignId: "cmp_1",
    outreachType: "CUSTOMER_OUTREACH",
    templateId: "tpl_1",
    contactListId: "lst_1",
    assignmentMode: "SEQUENCE_ONLY",
    eligibleTemplates: [
      {
        id: "tpl_1",
        name: "Main",
        version: 1,
        subject: "Hi {{firstName|there}}",
        bodyHtml: "<p>Hello {{firstName|there}} from {{company}}</p>",
        bodyText: "Hello {{firstName|there}} from {{company}}",
        isFallback: true,
        attachments: [],
      },
    ],
    sequenceSteps: [
      {
        stepIndex: 0,
        templateId: "tpl_1",
        subjectMode: "CUSTOM",
        customSubject: null,
        delayDays: 0,
        delayBusinessDaysOnly: true,
        purpose: "Initial Outreach",
        template: {
          id: "tpl_1",
          name: "Main",
          version: 1,
          subject: "Hi {{firstName|there}}",
          bodyHtml: "<p>Hello {{firstName|there}} from {{company}}</p>",
          bodyText: "Hello {{firstName|there}} from {{company}}",
          attachments: [],
        },
      },
    ],
    rules: [],
    overrides: [],
    members: [
      {
        contactId: "c_1",
        contact: {
          id: "c_1",
          email: "a@hotel.test",
          firstName: "Asha",
          lastName: "Rao",
          company: "Sea View",
          title: "GM",
          phone: "+91-9876543210",
          hotelSegment: "LUXURY",
          hotelSegmentConfidence: 0.9,
          hotelSegmentStatus: "VERIFIED",
          contactPersona: "OWNER",
          contactPersonaConfidence: 0.9,
          contactPersonaStatus: "VERIFIED",
          customFields: { city: "Goa", unrelatedSecret: "do-not-hash" },
          emailVerificationStatus: "VALID",
          emailVerificationReason: null,
          emailVerifiedAt: new Date("2026-12-01T00:00:00Z"),
        },
      },
      {
        contactId: "c_2",
        contact: {
          id: "c_2",
          email: "b@hotel.test",
          firstName: "Bikram",
          lastName: "Sen",
          company: "Bay Inn",
          title: "Director",
          phone: null,
          hotelSegment: null,
          hotelSegmentConfidence: null,
          hotelSegmentStatus: null,
          contactPersona: null,
          contactPersonaConfidence: null,
          contactPersonaStatus: null,
          customFields: { unrelatedSecret: "ignore-me", city: "Jaipur" },
          emailVerificationStatus: "VALID",
          emailVerificationReason: null,
          emailVerifiedAt: new Date("2026-12-01T00:00:00Z"),
        },
      },
    ],
    suppressedByEmail: new Map(),
    bouncedEmails: new Set(),
    isVerificationStaleFn: () => false,
  };
}

describe("campaign-review-snapshot pure helpers (remediated)", () => {
  it("canonicalJson produces identical output regardless of object key order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
  });

  it("computeConfigFingerprint is order-independent, minimizes custom fields, and ignores dynamic compliance", () => {
    const inputA = makeBaseInput();
    const inputB = makeBaseInput();
    inputB.members = [...inputB.members].reverse();
    expect(computeConfigFingerprint(inputA)).toBe(computeConfigFingerprint(inputB));

    // Unrelated custom field change must NOT change content fingerprint
    const inputUnrelated = makeBaseInput();
    inputUnrelated.members[0]!.contact.customFields = { city: "Goa", unrelatedSecret: "changed" };
    expect(computeConfigFingerprint(inputUnrelated)).toBe(computeConfigFingerprint(inputA));

    // Dynamic compliance changes must NOT change immutable content fingerprint
    const inputCompliance = makeBaseInput();
    inputCompliance.suppressedByEmail = new Map([["a@hotel.test", "UNSUBSCRIBE"]]);
    inputCompliance.bouncedEmails = new Set(["b@hotel.test"]);
    inputCompliance.members[0]!.contact.emailVerificationStatus = "INVALID";
    expect(computeConfigFingerprint(inputCompliance)).toBe(computeConfigFingerprint(inputA));

    // Standard merge field edit (phone, hotelSegment, contactPersona, company) MUST change fingerprint
    const inputPhone = makeBaseInput();
    inputPhone.members[0]!.contact.phone = "+91-1111111111";
    expect(computeConfigFingerprint(inputPhone)).not.toBe(computeConfigFingerprint(inputA));

    const inputSegment = makeBaseInput();
    inputSegment.members[0]!.contact.hotelSegment = "BUDGET";
    expect(computeConfigFingerprint(inputSegment)).not.toBe(computeConfigFingerprint(inputA));

    const inputPersona = makeBaseInput();
    inputPersona.members[0]!.contact.contactPersona = "GM";
    expect(computeConfigFingerprint(inputPersona)).not.toBe(computeConfigFingerprint(inputA));
  });

  it("excludes synthesized keys from custom fields and adds corpus keys only when synthesized fields are used", () => {
    const noSynth = extractReferencedCustomFieldKeys([
      {
        subject: "Hi {{firstName}} at {{company}}",
        bodyHtml: "<p>{{decisionMakerContact}} - {{city|India}} - {{phone}} - {{hotelSegment}} - {{contactPersona}}</p>",
      },
    ]);
    expect(noSynth.has("decisionMakerContact")).toBe(true);
    expect(noSynth.has("city")).toBe(true);
    expect(noSynth.has("firstName")).toBe(false);
    expect(noSynth.has("phone")).toBe(false);
    expect(noSynth.has("hotelSegment")).toBe(false);
    expect(noSynth.has("contactPersona")).toBe(false);
    expect(noSynth.has("aboutCompany")).toBe(false);

    const withGreetingOnly = extractReferencedCustomFieldKeys([
      {
        subject: "Quick note for {{company}}",
        bodyHtml: "<p>{{greetingLine}} Nice to connect.</p>",
      },
    ]);
    expect(withGreetingOnly.has("greetingLine")).toBe(false);
    expect(withGreetingOnly.has("aboutCompany")).toBe(false);
    expect(withGreetingOnly.has("partnershipOpportunity")).toBe(false);

    const withWhatItDoes = extractReferencedCustomFieldKeys([
      {
        subject: "Partnering with {{company}}",
        bodyHtml: "<p>{{greetingLine}} Given your focus on {{whatItDoes}}...</p>",
      },
    ]);
    expect(withWhatItDoes.has("greetingLine")).toBe(false);
    expect(withWhatItDoes.has("aboutCompany")).toBe(true);
    expect(withWhatItDoes.has("description")).toBe(true);
    expect(withWhatItDoes.has("partnershipOpportunity")).toBe(false);

    expect(pickReferencedCustomFields({ city: "Goa", secret: "x" }, noSynth)).toEqual({ city: "Goa" });
  });

  it("marks custom override with literal {{token}} MISSING because dispatch sends custom content verbatim", () => {
    const base = makeBaseInput();
    const row = buildSnapshotRecipientRow({
      contact: base.members[0]!.contact,
      step0Template: {
        id: "tpl_custom",
        name: "Custom Override",
        version: 1,
        subject: "Hi {{firstName}}",
        bodyHtml: "<p>Hello {{company}}</p>",
        bodyText: "Hello {{company}}",
      },
      step0AssignmentSource: "OVERRIDE",
      step0RenderedSubject: "Hi {{firstName}}",
      step0IsCustom: true,
      sequenceSteps: [],
      referencedCustomFieldKeys: new Set(),
      suppressed: false,
    });
    expect(row.personalizationStatus).toBe("MISSING");
    expect(row.steps[0]!.unresolvedPlaceholders).toContain("{{firstName}}");
    expect(row.steps[0]!.unresolvedPlaceholders).toContain("{{company}}");
  });

  it("preserves threaded subject parity and per-step status", () => {
    const base = makeBaseInput();
    const contact = base.members[0]!.contact;
    const row = buildSnapshotRecipientRow({
      contact,
      step0Template: {
        id: "tpl_1",
        name: "Main",
        version: 1,
        subject: "Hi {{firstName}}",
        bodyHtml: "<p>Hello {{firstName}} in {{city}}</p>",
        bodyText: "Hello {{firstName}} in {{city}}",
      },
      step0AssignmentSource: "SEQUENCE",
      step0RenderedSubject: "Hi Asha",
      step0IsCustom: false,
      sequenceSteps: [
        {
          stepIndex: 0,
          templateId: "tpl_1",
          subjectMode: "CUSTOM",
          customSubject: null,
          template: {
            id: "tpl_1",
            name: "Main",
            version: 1,
            subject: "Hi {{firstName}}",
            bodyHtml: "<p>Hello {{firstName}} in {{city}}</p>",
            bodyText: "Hello {{firstName}} in {{city}}",
          },
        },
        {
          stepIndex: 1,
          templateId: "tpl_2",
          subjectMode: "THREADED",
          customSubject: null,
          template: {
            id: "tpl_2",
            name: "Follow-up 1",
            version: 3,
            subject: "Checking in",
            bodyHtml: "<p>Hi {{firstName}}, missing {{nonExistent}}</p>",
            bodyText: "Hi {{firstName}}, missing {{nonExistent}}",
          },
        },
      ],
      referencedCustomFieldKeys: new Set(["city", "nonExistent"]),
      suppressed: false,
    });

    expect(row.referencedCustomFields).toEqual({ city: "Goa" });
    expect(row.steps).toHaveLength(2);
    expect(row.steps[0]!.personalizationStatus).toBe("READY");
    expect(row.steps[1]!.templateVersion).toBe(3);
    expect(row.steps[1]!.personalizationStatus).toBe("MISSING");
    expect(row.steps[1]!.missingFields).toContain("nonExistent");
    expect(row.personalizationStatus).toBe("MISSING");
  });

  it("enforces strict snapshot lifecycle state transitions", () => {
    expect(isValidSnapshotTransition("BUILDING", "ACTIVE")).toBe(true);
    expect(isValidSnapshotTransition("BUILDING", "FAILED")).toBe(true);
    expect(isValidSnapshotTransition("ACTIVE", "SUPERSEDED")).toBe(true);
    expect(isValidSnapshotTransition("ACTIVE", "APPROVED")).toBe(true);
    expect(isValidSnapshotTransition("ACTIVE", "REJECTED")).toBe(true);
    expect(isValidSnapshotTransition("ACTIVE", "WITHDRAWN")).toBe(true);

    expect(isValidSnapshotTransition("FAILED", "ACTIVE")).toBe(false);
    expect(isValidSnapshotTransition("WITHDRAWN", "ACTIVE")).toBe(false);
    expect(isValidSnapshotTransition("APPROVED", "WITHDRAWN")).toBe(false);
    expect(isValidSnapshotTransition("SUPERSEDED", "ACTIVE")).toBe(false);
    expect(() => assertValidSnapshotTransition("FAILED", "ACTIVE")).toThrow(/Cannot transition review snapshot/);
  });

  it("computeSnapshotHash and recipientDigest include phone/segment/persona and are order-independent", () => {
    const fp = "fp_abc";
    expect(
      computeSnapshotHash(fp, [
        { email: "b@hotel.test", recipientDigest: "d2" },
        { email: "A@HOTEL.TEST", recipientDigest: "d1" },
      ])
    ).toBe(
      computeSnapshotHash(fp, [
        { email: "a@hotel.test", recipientDigest: "d1" },
        { email: "b@hotel.test", recipientDigest: "d2" },
      ])
    );

    const sd1 = computeStepDigest({
      stepIndex: 0,
      templateId: "tpl_1",
      templateName: "Main",
      templateVersion: 1,
      assignmentSource: "SEQUENCE",
      personalizationStatus: "READY",
      missingFields: [],
      fallbackFields: [],
      unresolvedPlaceholders: [],
    });
    const recBase = {
      contactId: "c_1",
      email: "a@hotel.test",
      firstName: "Asha",
      lastName: "Rao",
      company: "Sea View",
      title: "GM",
      phone: "+91-9876543210",
      hotelSegment: "LUXURY",
      contactPersona: "OWNER",
      personalizationStatus: "READY" as const,
      effectiveGreeting: "Hi Asha,",
      referencedCustomFields: { city: "Goa" },
    };
    const d1 = computeRecipientDigest(recBase, [
      {
        stepIndex: 0,
        templateId: "tpl_1",
        templateName: "Main",
        templateVersion: 1,
        assignmentSource: "SEQUENCE",
        personalizationStatus: "READY",
        missingFields: [],
        fallbackFields: [],
        unresolvedPlaceholders: [],
        stepDigest: sd1,
      },
    ]);
    const d2 = computeRecipientDigest({ ...recBase, phone: "+91-0000000000" }, [
      {
        stepIndex: 0,
        templateId: "tpl_1",
        templateName: "Main",
        templateVersion: 1,
        assignmentSource: "SEQUENCE",
        personalizationStatus: "READY",
        missingFields: [],
        fallbackFields: [],
        unresolvedPlaceholders: [],
        stepDigest: sd1,
      },
    ]);
    expect(d1).not.toBe(d2);
  });

  it("validates frozen deliverySettings with shared schemas (rate range, automation enum, schedule, required fields)", () => {
    const valid = {
      fromName: "FocusRealm",
      fromEmail: "founder@focusrealm.org",
      replyTo: null,
      mailboxId: "mb_1",
      outreachIdentityId: null,
      sendRatePerMinute: 20,
      automationMode: "APPROVAL_REQUIRED",
      scheduleConfig: null,
    };
    expect(isValidSnapshotDeliverySettings(valid)).toBe(true);
    expect(
      isValidSnapshotDeliverySettings({
        ...valid,
        scheduleConfig: { timezone: "Asia/Kolkata", steps: [] },
      })
    ).toBe(true);

    // Rate bounds & types
    expect(isValidSnapshotDeliverySettings({ ...valid, sendRatePerMinute: -5 })).toBe(false);
    expect(isValidSnapshotDeliverySettings({ ...valid, sendRatePerMinute: 0 })).toBe(false);
    expect(isValidSnapshotDeliverySettings({ ...valid, sendRatePerMinute: 121 })).toBe(false);
    expect(isValidSnapshotDeliverySettings({ ...valid, sendRatePerMinute: 20.5 })).toBe(false);
    expect(isValidSnapshotDeliverySettings({ ...valid, sendRatePerMinute: "20" })).toBe(false);

    // Invalid automation mode enum
    expect(isValidSnapshotDeliverySettings({ ...valid, automationMode: "YOLO_MODE" })).toBe(false);

    // Malformed scheduleConfig
    expect(
      isValidSnapshotDeliverySettings({
        ...valid,
        scheduleConfig: { timezone: "Not/A_Real_Zone", steps: [] },
      })
    ).toBe(false);

    // Missing required fields
    expect(isValidSnapshotDeliverySettings({ ...valid, fromName: "" })).toBe(false);
    const { mailboxId: _m, ...missingMailbox } = valid;
    expect(isValidSnapshotDeliverySettings(missingMailbox)).toBe(false);
    const { scheduleConfig: _s, ...missingSchedule } = valid;
    expect(isValidSnapshotDeliverySettings(missingSchedule)).toBe(false);
  });
});

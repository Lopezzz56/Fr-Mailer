import { describe, it, expect } from "vitest";
import { serializeCampaignSnapshot, isCampaignDirty, type CampaignEditableSnapshotInput } from "./campaign-dirty.js";

function baseCampaign(overrides: Partial<CampaignEditableSnapshotInput> = {}): CampaignEditableSnapshotInput {
  return {
    name: "MISE Q4 Outreach",
    description: "GM campaign",
    outreachType: "CUSTOMER_OUTREACH",
    contactListId: "list-1",
    fromName: "Frank Lopes",
    fromEmail: "founderoffice@focusrealm.org",
    mailboxId: "mb-1",
    replyTo: "founderoffice@focusrealm.org",
    sendRatePerMinute: 10,
    automationMode: "APPROVAL_REQUIRED",
    templates: [
      { templateId: "tpl-a", isFallback: true, priority: 0 },
      { templateId: "tpl-b", isFallback: false, priority: 1 },
    ],
    rules: [
      {
        templateId: "tpl-b",
        priority: 1,
        hotelSegment: "LUXURY",
        contactPersona: "GENERAL_MANAGER",
        city: "",
        requiresVerified: true,
        minConfidence: 0.8,
        description: "Luxury GMs",
      },
    ],
    sequenceSteps: [
      { stepIndex: 0, templateId: "tpl-a", delayDays: 0, delayBusinessDaysOnly: false, subjectMode: "STANDALONE", purpose: "Initial outreach" },
      { stepIndex: 1, templateId: "tpl-b", delayDays: 3, delayBusinessDaysOnly: true, subjectMode: "THREADED", purpose: "Follow-up 1" },
    ],
    ...overrides,
  };
}

describe("Campaign Dirty-State & Save Changes Snapshot", () => {
  it("reports clean when no editable field changed", () => {
    const initial = serializeCampaignSnapshot(baseCampaign());
    const current = serializeCampaignSnapshot(baseCampaign());
    expect(isCampaignDirty(initial, current)).toBe(false);
  });

  it("reports dirty immediately when adding a template", () => {
    const initial = serializeCampaignSnapshot(baseCampaign());
    const added = serializeCampaignSnapshot(
      baseCampaign({
        templates: [
          { templateId: "tpl-a", isFallback: true, priority: 0 },
          { templateId: "tpl-b", isFallback: false, priority: 1 },
          { templateId: "tpl-c", isFallback: false, priority: 2 },
        ],
      })
    );
    expect(isCampaignDirty(initial, added)).toBe(true);
  });

  it("reports dirty when removing a template", () => {
    const initial = serializeCampaignSnapshot(baseCampaign());
    const removed = serializeCampaignSnapshot(
      baseCampaign({
        templates: [{ templateId: "tpl-a", isFallback: true, priority: 0 }],
      })
    );
    expect(isCampaignDirty(initial, removed)).toBe(true);
  });

  it("returns to clean when adding and then removing the same template", () => {
    const initial = serializeCampaignSnapshot(baseCampaign());
    const afterAddAndRemove = serializeCampaignSnapshot(
      baseCampaign({
        templates: [
          { templateId: "tpl-a", isFallback: true, priority: 0 },
          { templateId: "tpl-b", isFallback: false, priority: 1 },
        ],
      })
    );
    expect(isCampaignDirty(initial, afterAddAndRemove)).toBe(false);
  });

  it("reports dirty when templates are reordered", () => {
    const initial = serializeCampaignSnapshot(baseCampaign());
    const reordered = serializeCampaignSnapshot(
      baseCampaign({
        templates: [
          { templateId: "tpl-b", isFallback: false, priority: 0 },
          { templateId: "tpl-a", isFallback: true, priority: 1 },
        ],
      })
    );
    expect(isCampaignDirty(initial, reordered)).toBe(true);
  });

  it("reports dirty for campaign name, sender, list, sequence, and rate changes", () => {
    const initial = serializeCampaignSnapshot(baseCampaign());
    expect(isCampaignDirty(initial, serializeCampaignSnapshot(baseCampaign({ name: "Renamed Campaign" })))).toBe(true);
    expect(isCampaignDirty(initial, serializeCampaignSnapshot(baseCampaign({ contactListId: "list-2" })))).toBe(true);
    expect(isCampaignDirty(initial, serializeCampaignSnapshot(baseCampaign({ mailboxId: "mb-2" })))).toBe(true);
    expect(isCampaignDirty(initial, serializeCampaignSnapshot(baseCampaign({ sendRatePerMinute: 5 })))).toBe(true);
    expect(
      isCampaignDirty(
        initial,
        serializeCampaignSnapshot(
          baseCampaign({
            sequenceSteps: [
              { stepIndex: 0, templateId: "tpl-a", delayDays: 0, delayBusinessDaysOnly: false, subjectMode: "STANDALONE", purpose: "Initial outreach" },
              { stepIndex: 1, templateId: "tpl-b", delayDays: 5, delayBusinessDaysOnly: true, subjectMode: "THREADED", purpose: "Follow-up 1" },
            ],
          })
        )
      )
    ).toBe(true);
  });

  it("reports clean before initial snapshot is captured", () => {
    const current = serializeCampaignSnapshot(baseCampaign());
    expect(isCampaignDirty(null, current)).toBe(false);
  });
});

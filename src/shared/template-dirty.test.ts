import { describe, it, expect } from "vitest";
import { isTemplateDirty, isTemplateTextDirty, type TemplateDraftLike } from "./template-dirty.js";

const baseDraft: TemplateDraftLike = {
  name: "Hotel Intro",
  description: "First touch",
  category: "Outreach",
  subject: "Hello {{company}}",
  mode: "text",
  body: "Hi {{firstName}},",
  textAlt: "",
  scope: "PERSONAL",
};

describe("Template Dirty-State (Text + Attachments)", () => {
  it("reports clean when draft matches saved and no attachment changes are staged", () => {
    expect(
      isTemplateDirty({
        draft: { ...baseDraft },
        saved: { ...baseDraft },
        pendingAttachmentsCount: 0,
        pendingRemovalIdsCount: 0,
      })
    ).toBe(false);
  });

  it("marks template dirty when adding a pending attachment", () => {
    expect(
      isTemplateDirty({
        draft: { ...baseDraft },
        saved: { ...baseDraft },
        pendingAttachmentsCount: 1,
        pendingRemovalIdsCount: 0,
      })
    ).toBe(true);
    expect(isTemplateTextDirty({ ...baseDraft }, { ...baseDraft })).toBe(false);
  });

  it("marks template dirty when removing an existing saved attachment", () => {
    expect(
      isTemplateDirty({
        draft: { ...baseDraft },
        saved: { ...baseDraft },
        pendingAttachmentsCount: 0,
        pendingRemovalIdsCount: 1,
      })
    ).toBe(true);
  });

  it("marks template dirty when replacing an attachment (remove + add)", () => {
    expect(
      isTemplateDirty({
        draft: { ...baseDraft },
        saved: { ...baseDraft },
        pendingAttachmentsCount: 1,
        pendingRemovalIdsCount: 1,
      })
    ).toBe(true);
  });

  it("returns to clean when a newly queued attachment is removed before saving", () => {
    const afterAdd = isTemplateDirty({
      draft: { ...baseDraft },
      saved: { ...baseDraft },
      pendingAttachmentsCount: 1,
      pendingRemovalIdsCount: 0,
    });
    const afterRemoveQueued = isTemplateDirty({
      draft: { ...baseDraft },
      saved: { ...baseDraft },
      pendingAttachmentsCount: 0,
      pendingRemovalIdsCount: 0,
    });
    expect(afterAdd).toBe(true);
    expect(afterRemoveQueued).toBe(false);
  });

  it("resets dirty state after save and retains dirty state if save fails", () => {
    // Before save (pending removal)
    expect(
      isTemplateDirty({
        draft: { ...baseDraft },
        saved: { ...baseDraft },
        pendingAttachmentsCount: 0,
        pendingRemovalIdsCount: 1,
      })
    ).toBe(true);

    // After failed save (pending removal still staged)
    expect(
      isTemplateDirty({
        draft: { ...baseDraft },
        saved: { ...baseDraft },
        pendingAttachmentsCount: 0,
        pendingRemovalIdsCount: 1,
      })
    ).toBe(true);

    // After successful save (pending lists cleared)
    expect(
      isTemplateDirty({
        draft: { ...baseDraft },
        saved: { ...baseDraft },
        pendingAttachmentsCount: 0,
        pendingRemovalIdsCount: 0,
      })
    ).toBe(false);
  });
});

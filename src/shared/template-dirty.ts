export interface TemplateDraftLike {
  name: string;
  description: string;
  category: string;
  subject: string;
  mode: "text" | "html";
  body: string;
  textAlt: string;
  scope: string;
}

export interface TemplateDirtyInput {
  draft: TemplateDraftLike | null;
  saved: TemplateDraftLike | null;
  pendingAttachmentsCount: number;
  pendingRemovalIdsCount: number;
}

export function isTemplateTextDirty(draft: TemplateDraftLike | null, saved: TemplateDraftLike | null): boolean {
  if (!draft || !saved) return false;
  return (
    draft.name !== saved.name ||
    draft.description !== saved.description ||
    draft.category !== saved.category ||
    draft.scope !== saved.scope ||
    draft.subject !== saved.subject ||
    draft.mode !== saved.mode ||
    draft.body !== saved.body ||
    draft.textAlt !== saved.textAlt
  );
}

export function isTemplateDirty(input: TemplateDirtyInput): boolean {
  return (
    isTemplateTextDirty(input.draft, input.saved) ||
    input.pendingAttachmentsCount > 0 ||
    input.pendingRemovalIdsCount > 0
  );
}

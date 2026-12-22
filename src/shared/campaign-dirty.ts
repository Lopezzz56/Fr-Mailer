export interface CampaignDirtyTemplate {
  templateId: string;
  isFallback: boolean;
  priority: number;
}

export interface CampaignDirtyRule {
  templateId: string;
  priority: number;
  hotelSegment?: string | null;
  contactPersona?: string | null;
  city?: string | null;
  requiresVerified: boolean;
  minConfidence?: number | null;
  description?: string | null;
}

export interface CampaignDirtySequenceStep {
  stepIndex: number;
  templateId: string;
  delayDays: number;
  delayBusinessDaysOnly: boolean;
  subjectMode: string;
  purpose?: string | null;
}

export interface CampaignEditableSnapshotInput {
  name: string;
  description?: string | null;
  outreachType: string;
  contactListId: string;
  fromName: string;
  fromEmail?: string | null;
  mailboxId?: string | null;
  replyTo?: string | null;
  sendRatePerMinute: number | string;
  automationMode: string;
  templates: CampaignDirtyTemplate[];
  rules: CampaignDirtyRule[];
  sequenceSteps: CampaignDirtySequenceStep[];
}

/**
 * Produces a canonical string snapshot of all user-editable campaign fields.
 * Order of templates, rules, and sequenceSteps is preserved because order/priority
 * is meaningful for fallback selection, rule evaluation, and step progression.
 */
export function serializeCampaignSnapshot(input: CampaignEditableSnapshotInput): string {
  const rate = Math.min(Math.max(parseInt(String(input.sendRatePerMinute), 10) || 10, 1), 10);
  const canonical = {
    name: (input.name ?? "").trim(),
    description: (input.description ?? "").trim(),
    outreachType: input.outreachType || "CUSTOMER_OUTREACH",
    contactListId: input.contactListId || "",
    fromName: (input.fromName ?? "").trim(),
    fromEmail: (input.fromEmail ?? "").trim().toLowerCase(),
    mailboxId: input.mailboxId || "",
    replyTo: (input.replyTo ?? "").trim().toLowerCase(),
    sendRatePerMinute: rate,
    automationMode: input.automationMode || "APPROVAL_REQUIRED",
    templates: input.templates.map((t, idx) => ({
      templateId: t.templateId,
      isFallback: Boolean(t.isFallback),
      priority: Number.isFinite(t.priority) ? t.priority : idx,
    })),
    rules: input.rules.map((r) => ({
      templateId: r.templateId,
      priority: r.priority,
      hotelSegment: (r.hotelSegment ?? "").trim(),
      contactPersona: (r.contactPersona ?? "").trim(),
      city: (r.city ?? "").trim(),
      requiresVerified: Boolean(r.requiresVerified),
      minConfidence: r.minConfidence ?? null,
      description: (r.description ?? "").trim(),
    })),
    sequenceSteps: input.sequenceSteps.map((s, idx) => ({
      stepIndex: idx,
      templateId: s.templateId || "",
      delayDays: idx === 0 ? 0 : Number(s.delayDays) || 0,
      delayBusinessDaysOnly: Boolean(s.delayBusinessDaysOnly),
      subjectMode: s.subjectMode || "THREADED",
      purpose: (s.purpose ?? "").trim(),
    })),
  };
  return JSON.stringify(canonical);
}

export function isCampaignDirty(initialSnapshot: string | null, currentSnapshot: string): boolean {
  if (initialSnapshot === null) return false;
  return initialSnapshot !== currentSnapshot;
}

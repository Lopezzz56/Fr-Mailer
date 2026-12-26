// Immutable approved sequence snapshot builder & parser.
// Freezes step order, template IDs/versions/content, attachments, subject mode, delays, and scheduleConfig
// at approval time so post-approval template or delay edits cannot silently alter queued follow-ups.
import type { StoredTemplateAttachment } from "./template-storage.js";
import type { CampaignScheduleConfig } from "../../shared/scheduling.js";

export interface ApprovedSequenceStepSnapshot {
  stepIndex: number;
  purpose: string;
  delayDays: number;
  delayBusinessDaysOnly: boolean;
  subjectMode: string;
  customSubject: string | null;
  templateId: string;
  templateName: string;
  templateVersion: number;
  subject: string;
  bodyHtml: string;
  bodyText: string | null;
  attachments: StoredTemplateAttachment[];
}

export interface ApprovedSequenceSnapshot {
  schemaVersion: 1;
  approvalHash: string;
  approvedAt: string;
  scheduleConfig: CampaignScheduleConfig | null;
  steps: ApprovedSequenceStepSnapshot[];
}

export function buildApprovedSequenceSnapshot(params: {
  approvalHash: string;
  approvedAt: Date;
  scheduleConfig: unknown;
  sequenceSteps: Array<{
    stepIndex: number;
    purpose: string;
    delayDays: number;
    delayBusinessDaysOnly: boolean;
    subjectMode: string;
    customSubject: string | null;
    templateId: string;
    template: {
      id: string;
      name: string;
      version: number;
      subject: string;
      bodyHtml: string;
      bodyText: string | null;
      attachments: unknown;
    } | null;
  }>;
  storedAttachmentsFn: (raw: unknown) => StoredTemplateAttachment[];
}): ApprovedSequenceSnapshot {
  const sorted = [...params.sequenceSteps].sort((a, b) => a.stepIndex - b.stepIndex);
  const steps: ApprovedSequenceStepSnapshot[] = sorted.map((st) => {
    if (!st.template) {
      throw new Error(`Cannot snapshot sequence Step ${st.stepIndex}: missing template '${st.templateId}'.`);
    }
    return {
      stepIndex: st.stepIndex,
      purpose: st.purpose,
      delayDays: st.delayDays,
      delayBusinessDaysOnly: st.delayBusinessDaysOnly,
      subjectMode: st.subjectMode,
      customSubject: st.customSubject ?? null,
      templateId: st.template.id,
      templateName: st.template.name,
      templateVersion: st.template.version,
      subject: st.template.subject,
      bodyHtml: st.template.bodyHtml,
      bodyText: st.template.bodyText ?? null,
      attachments: params.storedAttachmentsFn(st.template.attachments),
    };
  });

  const clonedSchedule =
    params.scheduleConfig && typeof params.scheduleConfig === "object"
      ? (JSON.parse(JSON.stringify(params.scheduleConfig)) as CampaignScheduleConfig)
      : null;

  return {
    schemaVersion: 1,
    approvalHash: params.approvalHash,
    approvedAt: params.approvedAt.toISOString(),
    scheduleConfig: clonedSchedule,
    steps,
  };
}

/**
 * Schedule source of truth:
 * - Before approval: `Campaign.scheduleConfig`.
 * - After approval: `Campaign.approvedSequenceSnapshot.scheduleConfig` (kept atomically in sync
 *   with `Campaign.scheduleConfig` by `startCampaign` and `rescheduleRemainingCampaign`).
 * - Legacy campaigns without a snapshot: `Campaign.scheduleConfig`.
 *
 * `approvedSequenceSnapshot.steps` (template content, subject, body, attachments, versions,
 * step order, purpose, subjectMode) remains immutable across start and reschedule operations.
 */
export function updateSnapshotScheduleConfig(
  raw: unknown,
  scheduleConfig: CampaignScheduleConfig
): ApprovedSequenceSnapshot | null {
  const existing = parseApprovedSequenceSnapshot(raw);
  if (!existing) return null;
  const clonedSchedule = JSON.parse(JSON.stringify(scheduleConfig)) as CampaignScheduleConfig;
  return {
    ...existing,
    scheduleConfig: clonedSchedule,
  };
}

export function parseApprovedSequenceSnapshot(raw: unknown): ApprovedSequenceSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<ApprovedSequenceSnapshot>;
  if (candidate.schemaVersion !== 1 || !Array.isArray(candidate.steps) || typeof candidate.approvalHash !== "string") {
    return null;
  }
  return candidate as ApprovedSequenceSnapshot;
}

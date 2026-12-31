// Immutable Campaign Review Snapshot service (Phase B — Remediated).
//
// Manages staged snapshot creation: BUILDING -> ACTIVE | FAILED
// - Atomic submission: holds `review_snapshot:<campaignId>` advisory lock across
//   finalization + campaign DRAFT -> PENDING_APPROVAL transition + audit log in ONE tx.
// - DB-level partial unique index guarantees at most one ACTIVE snapshot per campaign.
// - `FOR SHARE` row locks during final stale-check close the read-to-commit race window.
// - Multi-row bulk INSERTs and PG-side SHA-256 aggregation avoid N+1 writes and unbounded RAM.
// - Separates immutable submitted content (configFingerprint) from dynamic compliance
//   (suppressions, bounces, verification status).
// - Strict data minimization: persists and hashes only referenced custom fields.
import crypto from "crypto";
import { Prisma } from "@prisma/client";
import prisma from "../db.js";
import { AppError } from "../middleware/error-handler.js";
import {
  contactMergeData,
  extractMergeFields,
  parseToken,
  renderEmail,
  validateTemplate,
} from "../../shared/merge.js";
import { SUPPRESSION_REASON_LABELS } from "../../shared/types.js";
import type {
  ReviewPersonalizationStatus,
  ReviewPersonalizationSummaryDto,
  ReviewSnapshotMetaDto,
  ReviewSnapshotStatus,
} from "../../shared/types.js";
import { analyzeRecipientPersonalization } from "./campaign-review-service.js";
import { storedAttachments } from "./template-storage.js";
import type { EligibleTemplate, SelectionRule, SequenceStepTemplateEntry } from "./template-selection.js";

type DbLike = typeof prisma | Prisma.TransactionClient;

export const DEFAULT_ABANDONED_BUILD_AGE_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_ORPHAN_ACTIVE_AGE_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_SNAPSHOT_BATCH_SIZE = 200;

/** Strict snapshot lifecycle state machine. Terminal states cannot transition. */
export const ALLOWED_SNAPSHOT_TRANSITIONS: Record<ReviewSnapshotStatus, readonly ReviewSnapshotStatus[]> = {
  BUILDING: ["ACTIVE", "FAILED"],
  FAILED: [],
  ACTIVE: ["SUPERSEDED", "APPROVED", "REJECTED", "WITHDRAWN"],
  SUPERSEDED: [],
  APPROVED: [],
  REJECTED: [],
  WITHDRAWN: [],
};

export function isValidSnapshotTransition(from: ReviewSnapshotStatus, to: ReviewSnapshotStatus): boolean {
  return ALLOWED_SNAPSHOT_TRANSITIONS[from].includes(to);
}

export function assertValidSnapshotTransition(from: ReviewSnapshotStatus, to: ReviewSnapshotStatus): void {
  if (!isValidSnapshotTransition(from, to)) {
    throw AppError.conflict(
      "INVALID_SNAPSHOT_TRANSITION",
      `Cannot transition review snapshot from ${from} to ${to}.`
    );
  }
}

/** Standard contact fields exposed directly by `contactMergeData()`. */
export const STANDARD_MERGE_KEYS = new Set([
  "email",
  "firstName",
  "lastName",
  "fullName",
  "company",
  "title",
  "phone",
  "hotelSegment",
  "contactPersona",
]);

/**
 * Synthesized partner-intelligence fields computed by `synthesizeRecipientPersonalization()`
 * that overwrite identically named custom fields during rendering.
 */
export const SYNTHESIZED_MERGE_KEYS = new Set([
  "greetingLine",
  "whatItDoes",
  "aboutCompany",
  "servicesProvided",
  "partnerStrength",
  "partnerOutcome",
  "partnerOffering",
  "initiativeHeadline",
  "partnerComplement",
  "partnerProposal",
  "partnershipOpportunity",
  "personalizationAngle",
  "partnerFocus",
  "partnerDomain",
  "partnerCategory",
  "partnerCategoryLabel",
]);

/**
 * Explicit per-synthesized-field custom-corpus dependencies from `partner-intelligence.ts`.
 * Avoids pulling in unrelated corpus fields when a template only uses e.g. `greetingLine`
 * or `whatItDoes`.
 */
export const SYNTHESIZED_FIELD_DEPENDENCIES: Record<string, readonly string[]> = {
  greetingLine: [],
  whatItDoes: ["aboutCompany", "whatItDoes", "What it does", "servicesProvided", "description", "overview", "industry", "category"],
  aboutCompany: ["aboutCompany", "whatItDoes", "What it does", "servicesProvided", "description", "overview", "industry", "category"],
  servicesProvided: ["aboutCompany", "whatItDoes", "What it does", "servicesProvided", "description", "overview", "industry", "category"],
  partnerFocus: ["aboutCompany", "whatItDoes", "What it does", "servicesProvided", "description", "overview", "industry", "category"],
  partnerDomain: ["aboutCompany", "whatItDoes", "What it does", "servicesProvided", "description", "overview", "industry", "category"],
  partnerCategory: ["aboutCompany", "whatItDoes", "What it does", "servicesProvided", "description", "overview", "industry", "category"],
  partnerCategoryLabel: ["aboutCompany", "whatItDoes", "What it does", "servicesProvided", "description", "overview", "industry", "category"],
  partnerStrength: ["aboutCompany", "whatItDoes", "What it does", "servicesProvided", "description", "overview", "industry", "category", "partnershipOpportunity", "Partnership opportunity", "personalizationAngle", "partnershipAngle", "potentialPartnership"],
  partnerOutcome: ["aboutCompany", "whatItDoes", "What it does", "servicesProvided", "description", "overview", "industry", "category", "partnershipOpportunity", "Partnership opportunity", "personalizationAngle", "partnershipAngle", "potentialPartnership"],
  partnerOffering: ["aboutCompany", "whatItDoes", "What it does", "servicesProvided", "description", "overview", "industry", "category", "partnershipOpportunity", "Partnership opportunity", "personalizationAngle", "partnershipAngle", "potentialPartnership"],
  initiativeHeadline: ["aboutCompany", "whatItDoes", "What it does", "servicesProvided", "description", "overview", "industry", "category", "partnershipOpportunity", "Partnership opportunity", "personalizationAngle", "partnershipAngle", "potentialPartnership"],
  partnerComplement: ["aboutCompany", "whatItDoes", "What it does", "servicesProvided", "description", "overview", "industry", "category", "partnershipOpportunity", "Partnership opportunity", "personalizationAngle", "partnershipAngle", "potentialPartnership"],
  partnerProposal: ["aboutCompany", "whatItDoes", "What it does", "servicesProvided", "description", "overview", "industry", "category", "partnershipOpportunity", "Partnership opportunity", "personalizationAngle", "partnershipAngle", "potentialPartnership"],
  partnershipOpportunity: ["aboutCompany", "whatItDoes", "What it does", "servicesProvided", "description", "overview", "industry", "category", "partnershipOpportunity", "Partnership opportunity", "personalizationAngle", "partnershipAngle", "potentialPartnership"],
  personalizationAngle: ["aboutCompany", "whatItDoes", "What it does", "servicesProvided", "description", "overview", "industry", "category", "partnershipOpportunity", "Partnership opportunity", "personalizationAngle", "partnershipAngle", "potentialPartnership"],
};

/** Canonical JSON serializer with deep-sorted object keys for deterministic hashing. */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${entries.join(",")}}`;
}

export function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function asStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) {
    if (v !== null && v !== undefined) out[k] = String(v);
  }
  return out;
}

/**
 * Extracts only the custom-field keys actually required to render the given templates/overrides.
 * - Excludes standard contact fields and synthesized partner-intelligence keys.
 * - Includes `CORPUS_CUSTOM_FIELD_KEYS` ONLY when at least one synthesized field is referenced.
 */
export function extractReferencedCustomFieldKeys(
  templates: Array<{ subject: string; bodyHtml: string; bodyText?: string | null }>
): Set<string> {
  const keys = new Set<string>();
  const tokenRe = /\{\{([^{}]*)\}\}/g;

  const inspectKey = (rawKey: string) => {
    const key = rawKey.startsWith("custom.") ? rawKey.slice("custom.".length) : rawKey;
    if (STANDARD_MERGE_KEYS.has(key)) return;
    if (SYNTHESIZED_MERGE_KEYS.has(key)) {
      const deps = SYNTHESIZED_FIELD_DEPENDENCIES[key] ?? [];
      for (const dep of deps) keys.add(dep);
      return;
    }
    keys.add(key);
  };

  for (const t of templates) {
    for (const part of [t.subject, t.bodyHtml, t.bodyText ?? ""]) {
      for (const m of part.matchAll(tokenRe)) {
        const parsed = parseToken(m[1]!);
        if (!parsed) continue;
        for (const chainKey of parsed.fieldChain) {
          inspectKey(chainKey);
        }
      }
    }
    for (const field of extractMergeFields({
      subject: t.subject,
      bodyHtml: t.bodyHtml,
      bodyText: t.bodyText ?? null,
    })) {
      inspectKey(field.name);
    }
  }

  return keys;
}

/** Picks only the referenced custom fields from a contact's raw customFields JSON. */
export function pickReferencedCustomFields(
  rawCustomFields: unknown,
  referencedKeys: Set<string>
): Record<string, string> {
  if (referencedKeys.size === 0) return {};
  const all = asStringRecord(rawCustomFields);
  const picked: Record<string, string> = {};
  for (const key of [...referencedKeys].sort()) {
    if (key in all) {
      picked[key] = all[key]!;
    }
  }
  return picked;
}

export interface SnapshotTemplateEntry {
  id: string;
  name: string;
  version: number;
  subject: string;
  bodyHtml: string;
  bodyText: string | null;
  isFallback: boolean;
  attachments: Array<{ id: string; name: string; contentType: string; size: number; storageKey: string }>;
}

export interface SnapshotSequenceStepConfig {
  stepIndex: number;
  templateId: string;
  templateName: string;
  templateVersion: number;
  subject: string;
  bodyHtml: string;
  bodyText: string | null;
  subjectMode: string;
  customSubject: string | null;
  delayDays: number;
  delayBusinessDaysOnly: boolean;
  purpose: string;
  attachments: Array<{ id: string; name: string; contentType: string; size: number; storageKey: string }>;
}

export interface SnapshotDeliverySettings {
  fromName: string;
  fromEmail: string | null;
  replyTo: string | null;
  mailboxId: string | null;
  outreachIdentityId: string | null;
  sendRatePerMinute: number;
  automationMode: string;
  scheduleConfig: unknown;
}

export interface SnapshotConfigInput {
  campaignId: string;
  outreachType: string;
  templateId: string;
  contactListId: string;
  assignmentMode: string;
  /** Whether dispatch appends the signed per-Send unsubscribe footer via withFooter(). */
  hasUnsubscribeFooter?: boolean;
  /** Frozen campaign delivery settings (sender identity, automation, rate, schedule). */
  deliverySettings?: SnapshotDeliverySettings;
  eligibleTemplates: EligibleTemplate[];
  sequenceSteps: Array<{
    stepIndex: number;
    templateId: string;
    subjectMode: string;
    customSubject: string | null;
    delayDays: number;
    delayBusinessDaysOnly: boolean;
    purpose: string;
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
  rules: SelectionRule[];
  overrides: Array<{
    contactId: string;
    templateId: string;
    isCustom: boolean;
    customSubject: string | null;
    customBodyHtml: string | null;
    customBodyText: string | null;
    reason: string | null;
  }>;
  members: Array<{
    contactId: string;
    contact: {
      id: string;
      email: string;
      firstName: string | null;
      lastName: string | null;
      company: string | null;
      title: string | null;
      phone: string | null;
      hotelSegment: string | null;
      hotelSegmentConfidence: number | null;
      hotelSegmentStatus: string | null;
      contactPersona: string | null;
      contactPersonaConfidence: number | null;
      contactPersonaStatus: string | null;
      customFields: unknown;
      emailVerificationStatus?: string | null;
      emailVerificationReason?: string | null;
      emailVerifiedAt?: Date | null;
    };
  }>;
  /** Dynamic compliance state is intentionally excluded from content fingerprint. */
  suppressedByEmail?: Map<string, string>;
  bouncedEmails?: Set<string>;
  isVerificationStaleFn?: (verifiedAt: Date | null) => boolean;
}

export function buildSnapshotTemplateConfig(input: SnapshotConfigInput) {
  const templates: SnapshotTemplateEntry[] = [...input.eligibleTemplates]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((t) => ({
      id: t.id,
      name: t.name,
      version: t.version,
      subject: t.subject,
      bodyHtml: t.bodyHtml,
      bodyText: t.bodyText ?? null,
      isFallback: Boolean(t.isFallback),
      attachments: (t.attachments ?? [])
        .map((a) => ({ id: a.id, name: a.name, contentType: a.contentType, size: a.size, storageKey: a.storageKey }))
        .sort((a, b) => `${a.id}:${a.name}`.localeCompare(`${b.id}:${b.name}`)),
    }));

  const sequenceSteps: SnapshotSequenceStepConfig[] = [...input.sequenceSteps]
    .sort((a, b) => a.stepIndex - b.stepIndex)
    .map((st) => ({
      stepIndex: st.stepIndex,
      templateId: st.templateId,
      templateName: st.template?.name ?? "Missing template",
      templateVersion: st.template?.version ?? 0,
      subject: st.template?.subject ?? "",
      bodyHtml: st.template?.bodyHtml ?? "",
      bodyText: st.template?.bodyText ?? null,
      subjectMode: st.subjectMode,
      customSubject: st.customSubject,
      delayDays: st.delayDays,
      delayBusinessDaysOnly: st.delayBusinessDaysOnly,
      purpose: st.purpose,
      attachments: st.template
        ? storedAttachments(st.template.attachments)
            .map((a) => ({ id: a.id, name: a.name, contentType: a.contentType, size: a.size, storageKey: a.storageKey }))
            .sort((a, b) => `${a.id}:${a.name}`.localeCompare(`${b.id}:${b.name}`))
        : [],
    }));

  const rules = [...input.rules]
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
    .map((r) => ({
      id: r.id,
      templateId: r.templateId,
      priority: r.priority,
      hotelSegment: r.hotelSegment ?? null,
      contactPersona: r.contactPersona ?? null,
      requiresVerified: Boolean(r.requiresVerified),
      minConfidence: r.minConfidence ?? null,
      city: r.city ?? null,
      description: r.description ?? null,
    }));

  const overrides = [...input.overrides]
    .sort((a, b) => a.contactId.localeCompare(b.contactId))
    .map((o) => ({
      contactId: o.contactId,
      templateId: o.templateId,
      isCustom: o.isCustom,
      customSubject: o.customSubject,
      customBodyHtml: o.customBodyHtml,
      customBodyText: o.customBodyText,
      reason: o.reason,
    }));

  return {
    outreachType: input.outreachType,
    templateId: input.templateId,
    contactListId: input.contactListId,
    assignmentMode: input.assignmentMode,
    hasUnsubscribeFooter: input.hasUnsubscribeFooter ?? true,
    deliverySettings: input.deliverySettings
      ? {
          fromName: input.deliverySettings.fromName,
          fromEmail: input.deliverySettings.fromEmail ?? null,
          replyTo: input.deliverySettings.replyTo ?? null,
          mailboxId: input.deliverySettings.mailboxId ?? null,
          outreachIdentityId: input.deliverySettings.outreachIdentityId ?? null,
          sendRatePerMinute: input.deliverySettings.sendRatePerMinute,
          automationMode: input.deliverySettings.automationMode,
          scheduleConfig: input.deliverySettings.scheduleConfig ?? null,
        }
      : null,
    templates,
    sequenceSteps,
    rules,
    overrides,
  };
}

/** Collects referenced custom-field keys across templates, sequence steps, and custom overrides. */
export function getCampaignReferencedCustomFieldKeys(input: SnapshotConfigInput): Set<string> {
  const parts: Array<{ subject: string; bodyHtml: string; bodyText?: string | null }> = [
    ...input.eligibleTemplates,
    ...input.sequenceSteps
      .map((s) => s.template)
      .filter((t): t is NonNullable<typeof t> => Boolean(t)),
    ...input.overrides
      .filter((o) => o.isCustom && o.customSubject && o.customBodyHtml)
      .map((o) => ({
        subject: o.customSubject!,
        bodyHtml: o.customBodyHtml!,
        bodyText: o.customBodyText,
      })),
  ];
  return extractReferencedCustomFieldKeys(parts);
}

/**
 * Deterministic SHA-256 fingerprint covering IMMUTABLE submitted content:
 * templates, sequence steps, rules, overrides, list membership, and ONLY the
 * contact fields relevant to assignment & rendering.
 *
 * Dynamic compliance (suppressions, bounces, email verification) is intentionally
 * EXCLUDED so compliance events never masquerade as content mutations.
 */
export function computeConfigFingerprint(input: SnapshotConfigInput): string {
  const templateConfig = buildSnapshotTemplateConfig(input);
  const referencedKeys = getCampaignReferencedCustomFieldKeys(input);

  const memberInputs = [...input.members]
    .map(({ contact }) => {
      const emailLower = contact.email.toLowerCase();
      return {
        contactId: contact.id,
        email: emailLower,
        firstName: contact.firstName ?? null,
        lastName: contact.lastName ?? null,
        company: contact.company ?? null,
        title: contact.title ?? null,
        phone: contact.phone ?? null,
        hotelSegment: contact.hotelSegment ?? null,
        hotelSegmentConfidence: contact.hotelSegmentConfidence ?? null,
        hotelSegmentStatus: contact.hotelSegmentStatus ?? null,
        contactPersona: contact.contactPersona ?? null,
        contactPersonaConfidence: contact.contactPersonaConfidence ?? null,
        contactPersonaStatus: contact.contactPersonaStatus ?? null,
        referencedCustomFields: pickReferencedCustomFields(contact.customFields, referencedKeys),
      };
    })
    .sort((a, b) => a.email.localeCompare(b.email) || a.contactId.localeCompare(b.contactId));

  return sha256Hex(
    canonicalJson({
      templateConfig,
      members: memberInputs,
    })
  );
}

export interface SnapshotStepRowInput {
  stepIndex: number;
  templateId: string;
  templateName: string;
  templateVersion: number;
  assignmentSource: string;
  personalizationStatus: ReviewPersonalizationStatus;
  missingFields: string[];
  fallbackFields: string[];
  unresolvedPlaceholders: string[];
  stepDigest: string;
}

export interface SnapshotRecipientRowInput {
  contactId: string | null;
  email: string;
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  title: string | null;
  phone: string | null;
  hotelSegment: string | null;
  contactPersona: string | null;
  personalizationStatus: ReviewPersonalizationStatus;
  effectiveGreeting: string;
  referencedCustomFields: Record<string, string>;
  recipientDigest: string;
  suppressed: boolean;
  steps: SnapshotStepRowInput[];
}

export function computeStepDigest(step: Omit<SnapshotStepRowInput, "stepDigest">): string {
  return sha256Hex(
    canonicalJson({
      stepIndex: step.stepIndex,
      templateId: step.templateId,
      templateName: step.templateName,
      templateVersion: step.templateVersion,
      assignmentSource: step.assignmentSource,
      personalizationStatus: step.personalizationStatus,
      missingFields: [...step.missingFields].sort(),
      fallbackFields: [...step.fallbackFields].sort(),
      unresolvedPlaceholders: [...step.unresolvedPlaceholders].sort(),
    })
  );
}

export function computeRecipientDigest(
  recipient: Omit<SnapshotRecipientRowInput, "recipientDigest" | "steps" | "suppressed"> & {
    phone?: string | null;
    hotelSegment?: string | null;
    contactPersona?: string | null;
  },
  steps: SnapshotStepRowInput[]
): string {
  return sha256Hex(
    canonicalJson({
      contactId: recipient.contactId,
      email: recipient.email.toLowerCase(),
      firstName: recipient.firstName,
      lastName: recipient.lastName,
      company: recipient.company,
      title: recipient.title,
      phone: recipient.phone ?? null,
      hotelSegment: recipient.hotelSegment ?? null,
      contactPersona: recipient.contactPersona ?? null,
      personalizationStatus: recipient.personalizationStatus,
      effectiveGreeting: recipient.effectiveGreeting,
      referencedCustomFields: asStringRecord(recipient.referencedCustomFields),
      steps: [...steps]
        .sort((a, b) => a.stepIndex - b.stepIndex)
        .map((s) => ({ stepIndex: s.stepIndex, stepDigest: s.stepDigest })),
    })
  );
}

export function computeSnapshotHash(
  configFingerprint: string,
  recipients: Array<{ email: string; recipientDigest: string }>
): string {
  const ordered = [...recipients]
    .map((r) => ({ email: r.email.toLowerCase(), recipientDigest: r.recipientDigest }))
    .sort((a, b) => a.email.localeCompare(b.email));
  return sha256Hex(
    canonicalJson({
      configFingerprint,
      recipients: ordered,
    })
  );
}

/**
 * Evaluates a single recipient across ALL configured sequence steps (Step 0 + follow-ups),
 * reusing `contactMergeData()`, `renderEmail()`, `validateTemplate()`, and
 * `analyzeRecipientPersonalization()` for full dispatch rendering parity.
 */
export function buildSnapshotRecipientRow(params: {
  contact: SnapshotConfigInput["members"][number]["contact"];
  step0Template: {
    id: string;
    name: string;
    version: number;
    subject: string;
    bodyHtml: string;
    bodyText: string | null;
  };
  step0AssignmentSource: string;
  step0RenderedSubject: string;
  step0IsCustom: boolean;
  sequenceSteps: Array<{
    stepIndex: number;
    templateId: string;
    subjectMode: string;
    customSubject: string | null;
    template: {
      id: string;
      name: string;
      version: number;
      subject: string;
      bodyHtml: string;
      bodyText: string | null;
    } | null;
  }>;
  referencedCustomFieldKeys: Set<string>;
  suppressed: boolean;
}): SnapshotRecipientRowInput {
  const { contact, step0Template, step0AssignmentSource, step0RenderedSubject, step0IsCustom, sequenceSteps } = params;
  const referencedCustomFields = pickReferencedCustomFields(contact.customFields, params.referencedCustomFieldKeys);
  const mergeData = contactMergeData(contact);

  const evaluateCustomStep0 = () => {
    // Dispatch sends custom override subject/body verbatim without calling renderEmail().
    // Any literal {{...}} token would be sent unresolved to the recipient, so never mark READY.
    const templateErrors = validateTemplate({
      subject: step0Template.subject,
      bodyHtml: step0Template.bodyHtml,
      bodyText: step0Template.bodyText,
    });
    const rawCombined = `${step0Template.subject}\n${step0Template.bodyHtml}\n${step0Template.bodyText ?? ""}`;
    const literalTokens = [...new Set(rawCombined.match(/\{\{[^{}]*\}\}/g) ?? [])];
    const unresolvedPlaceholders = [...new Set([...literalTokens, ...templateErrors])];
    return {
      status: (unresolvedPlaceholders.length > 0 ? "MISSING" : "READY") as ReviewPersonalizationStatus,
      missingFields: [],
      fallbackFields: [],
      unresolvedPlaceholders,
      effectiveGreeting: "",
    };
  };

  const steps: SnapshotStepRowInput[] = [];
  const sortedSteps = [...sequenceSteps].sort((a, b) => a.stepIndex - b.stepIndex);

  if (sortedSteps.length === 0) {
    const check = step0IsCustom
      ? evaluateCustomStep0()
      : analyzeRecipientPersonalization(
          { subject: step0Template.subject, bodyHtml: step0Template.bodyHtml, bodyText: step0Template.bodyText },
          contact
        );
    const stepBase = {
      stepIndex: 0,
      templateId: step0Template.id,
      templateName: step0Template.name,
      templateVersion: step0Template.version,
      assignmentSource: step0AssignmentSource,
      personalizationStatus: check.status,
      missingFields: check.missingFields,
      fallbackFields: check.fallbackFields,
      unresolvedPlaceholders: check.unresolvedPlaceholders,
    };
    steps.push({ ...stepBase, stepDigest: computeStepDigest(stepBase) });
  } else {
    let prevSubject = step0RenderedSubject;
    for (const st of sortedSteps) {
      if (st.stepIndex === 0) {
        const check = step0IsCustom
          ? evaluateCustomStep0()
          : analyzeRecipientPersonalization(
              { subject: step0Template.subject, bodyHtml: step0Template.bodyHtml, bodyText: step0Template.bodyText },
              contact
            );
        const stepBase = {
          stepIndex: 0,
          templateId: step0Template.id,
          templateName: step0Template.name,
          templateVersion: step0Template.version,
          assignmentSource: step0AssignmentSource,
          personalizationStatus: check.status,
          missingFields: check.missingFields,
          fallbackFields: check.fallbackFields,
          unresolvedPlaceholders: check.unresolvedPlaceholders,
        };
        steps.push({ ...stepBase, stepDigest: computeStepDigest(stepBase) });
        continue;
      }

      if (!st.template) {
        const stepBase = {
          stepIndex: st.stepIndex,
          templateId: st.templateId,
          templateName: "Missing template",
          templateVersion: 0,
          assignmentSource: "SEQUENCE",
          personalizationStatus: "MISSING" as ReviewPersonalizationStatus,
          missingFields: ["template"],
          fallbackFields: [],
          unresolvedPlaceholders: [],
        };
        steps.push({ ...stepBase, stepDigest: computeStepDigest(stepBase) });
        continue;
      }

      // Exact threaded subject parity with campaign-service.ts buildSequencePreviews()
      const rawSubject =
        st.subjectMode === "THREADED"
          ? /^re:\s*/i.test(prevSubject.trim())
            ? prevSubject.trim()
            : `Re: ${prevSubject.trim()}`
          : st.customSubject || st.template.subject;

      const check = analyzeRecipientPersonalization(
        { subject: rawSubject, bodyHtml: st.template.bodyHtml, bodyText: st.template.bodyText },
        contact
      );
      const rendered = renderEmail(
        { subject: rawSubject, bodyHtml: st.template.bodyHtml, bodyText: st.template.bodyText },
        mergeData
      );
      prevSubject = rendered.subject;

      const stepBase = {
        stepIndex: st.stepIndex,
        templateId: st.template.id,
        templateName: st.template.name,
        templateVersion: st.template.version,
        assignmentSource: "SEQUENCE",
        personalizationStatus: check.status,
        missingFields: check.missingFields,
        fallbackFields: check.fallbackFields,
        unresolvedPlaceholders: check.unresolvedPlaceholders,
      };
      steps.push({ ...stepBase, stepDigest: computeStepDigest(stepBase) });
    }
  }

  const step0Status = steps.find((s) => s.stepIndex === 0)?.personalizationStatus ?? "READY";
  let personalizationStatus: ReviewPersonalizationStatus = step0Status;
  if (steps.some((s) => s.personalizationStatus === "MISSING")) {
    personalizationStatus = "MISSING";
  } else if (steps.some((s) => s.personalizationStatus === "FALLBACK")) {
    personalizationStatus = "FALLBACK";
  }

  const effectiveGreeting = String(mergeData.greetingLine ?? "");

  const recipientBase = {
    contactId: contact.id,
    email: contact.email,
    firstName: contact.firstName ?? null,
    lastName: contact.lastName ?? null,
    company: contact.company ?? null,
    title: contact.title ?? null,
    phone: contact.phone ?? null,
    hotelSegment: contact.hotelSegment ?? null,
    contactPersona: contact.contactPersona ?? null,
    personalizationStatus,
    effectiveGreeting,
    referencedCustomFields,
  };

  return {
    ...recipientBase,
    recipientDigest: computeRecipientDigest(recipientBase, steps),
    suppressed: params.suppressed,
    steps,
  };
}

// ---------------------------------------------------------------------------
// Advisory lock, FOR SHARE source locking & bulk SQL persistence helpers
// ---------------------------------------------------------------------------

export async function acquireSnapshotLock(tx: DbLike, campaignId: string): Promise<void> {
  const key = `review_snapshot:${campaignId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

/**
 * Acquires FOR SHARE locks on all mutable source rows read during the final
 * stale-input check so concurrent UPDATE/DELETE cannot commit between
 * fingerprint verification and snapshot activation.
 */
/**
 * Canonical streaming SHA-256 snapshot hash matching `computeSnapshotHash()` byte-for-byte.
 * Uses Node `crypto` (no PostgreSQL sha256 extension required) and keyset streaming
 * so memory stays bounded to `batchSize`.
 */
export async function computeSnapshotHashStream(
  tx: Prisma.TransactionClient,
  snapshotId: string,
  configFingerprint: string,
  batchSize = DEFAULT_SNAPSHOT_BATCH_SIZE
): Promise<string> {
  const hash = crypto.createHash("sha256");
  hash.update(`{"configFingerprint":${JSON.stringify(configFingerprint)},"recipients":[`);

  let first = true;
  let lastEmail: string | null = null;
  let lastId: string | null = null;

  for (;;) {
    const rows: Array<{ id: string; email: string; recipientDigest: string }> =
      lastEmail === null
        ? await tx.$queryRaw<Array<{ id: string; email: string; recipientDigest: string }>>`
            SELECT "id", lower("email"::text) AS "email", "recipientDigest"
            FROM "campaign_review_recipients"
            WHERE "snapshotId" = ${snapshotId}
            ORDER BY lower("email"::text) ASC, "id" ASC
            LIMIT ${batchSize}
          `
        : await tx.$queryRaw<Array<{ id: string; email: string; recipientDigest: string }>>`
            SELECT "id", lower("email"::text) AS "email", "recipientDigest"
            FROM "campaign_review_recipients"
            WHERE "snapshotId" = ${snapshotId}
              AND (lower("email"::text), "id") > (${lastEmail}, ${lastId!})
            ORDER BY lower("email"::text) ASC, "id" ASC
            LIMIT ${batchSize}
          `;

    if (rows.length === 0) break;
    for (const r of rows) {
      if (!first) hash.update(",");
      first = false;
      hash.update(
        `{"email":${JSON.stringify(r.email)},"recipientDigest":${JSON.stringify(r.recipientDigest)}}`
      );
      lastEmail = r.email;
      lastId = r.id;
    }
    if (rows.length < batchSize) break;
  }

  hash.update("]}");
  return hash.digest("hex");
}

async function lockSourceRowsForShare(
  tx: Prisma.TransactionClient,
  campaignId: string,
  contactListId: string
): Promise<void> {
  await tx.$queryRaw`
    SELECT "id" FROM "campaigns" WHERE "id" = ${campaignId} FOR SHARE
  `;
  // Lock the parent contact_lists row FOR SHARE to block phantom INSERTs into campaign_members
  // (all membership writers acquire FOR UPDATE on contact_lists).
  await tx.$queryRaw`
    SELECT "id" FROM "contact_lists" WHERE "id" = ${contactListId} FOR SHARE
  `;
  await tx.$queryRaw`
    SELECT "id" FROM "campaign_templates" WHERE "campaignId" = ${campaignId} ORDER BY "id" FOR SHARE
  `;
  await tx.$queryRaw`
    SELECT "id" FROM "campaign_sequence_steps" WHERE "campaignId" = ${campaignId} ORDER BY "id" FOR SHARE
  `;
  await tx.$queryRaw`
    SELECT "id" FROM "campaign_rules" WHERE "campaignId" = ${campaignId} ORDER BY "id" FOR SHARE
  `;
  await tx.$queryRaw`
    SELECT "id" FROM "campaign_recipient_overrides" WHERE "campaignId" = ${campaignId} ORDER BY "id" FOR SHARE
  `;
  await tx.$queryRaw`
    SELECT "id" FROM "templates"
    WHERE "id" IN (
      SELECT "templateId" FROM "campaigns" WHERE "id" = ${campaignId}
      UNION
      SELECT "templateId" FROM "campaign_templates" WHERE "campaignId" = ${campaignId}
      UNION
      SELECT "templateId" FROM "campaign_sequence_steps" WHERE "campaignId" = ${campaignId}
      UNION
      SELECT "templateId" FROM "campaign_rules" WHERE "campaignId" = ${campaignId}
      UNION
      SELECT "templateId" FROM "campaign_recipient_overrides" WHERE "campaignId" = ${campaignId}
    )
    ORDER BY "id"
    FOR SHARE
  `;
  await tx.$queryRaw`
    SELECT "id" FROM "campaign_members" WHERE "contactListId" = ${contactListId} ORDER BY "id" FOR SHARE
  `;
  await tx.$queryRaw`
    SELECT c."id"
    FROM "contacts" c
    INNER JOIN "campaign_members" lm ON lm."contactId" = c."id"
    WHERE lm."contactListId" = ${contactListId}
    ORDER BY c."id"
    FOR SHARE
  `;
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(12).toString("base64url")}`;
}

export async function recoverAbandonedBuildingSnapshots(
  opts: { campaignId?: string; maxAgeMs?: number; db?: DbLike } = {}
): Promise<number> {
  const db = opts.db ?? prisma;
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_ABANDONED_BUILD_AGE_MS;
  const cutoff = new Date(Date.now() - maxAgeMs);

  if (opts.campaignId) {
    return db.$executeRaw`
      UPDATE "campaign_review_snapshots"
      SET "status" = 'FAILED'::"ReviewSnapshotStatus",
          "errorMessage" = COALESCE("errorMessage", 'Abandoned BUILDING snapshot recovered.'),
          "updatedAt" = NOW()
      WHERE "campaignId" = ${opts.campaignId}
        AND "status" = 'BUILDING'::"ReviewSnapshotStatus"
        AND "updatedAt" < ${cutoff}
    `;
  }

  return db.$executeRaw`
    UPDATE "campaign_review_snapshots"
    SET "status" = 'FAILED'::"ReviewSnapshotStatus",
        "errorMessage" = COALESCE("errorMessage", 'Abandoned BUILDING snapshot recovered.'),
        "updatedAt" = NOW()
    WHERE "status" = 'BUILDING'::"ReviewSnapshotStatus"
      AND "updatedAt" < ${cutoff}
  `;
}

/**
 * Recovers orphan ACTIVE snapshots left on DRAFT campaigns (e.g., hard crash
 * before transition). Never touches ACTIVE snapshots on PENDING_APPROVAL campaigns.
 */
export async function recoverOrphanActiveSnapshots(
  opts: { campaignId?: string; maxAgeMs?: number; db?: DbLike } = {}
): Promise<number> {
  const db = opts.db ?? prisma;
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_ORPHAN_ACTIVE_AGE_MS;
  const cutoff = new Date(Date.now() - maxAgeMs);

  if (opts.campaignId) {
    return db.$executeRaw`
      UPDATE "campaign_review_snapshots" s
      SET "status" = 'WITHDRAWN'::"ReviewSnapshotStatus",
          "decisionNote" = COALESCE(s."decisionNote", 'Orphan ACTIVE snapshot on DRAFT campaign recovered.'),
          "decidedAt" = NOW(),
          "updatedAt" = NOW()
      FROM "campaigns" c
      WHERE c."id" = s."campaignId"
        AND s."campaignId" = ${opts.campaignId}
        AND s."status" = 'ACTIVE'::"ReviewSnapshotStatus"
        AND c."status" = 'DRAFT'
        AND s."updatedAt" < ${cutoff}
    `;
  }

  return db.$executeRaw`
    UPDATE "campaign_review_snapshots" s
    SET "status" = 'WITHDRAWN'::"ReviewSnapshotStatus",
        "decisionNote" = COALESCE(s."decisionNote", 'Orphan ACTIVE snapshot on DRAFT campaign recovered.'),
        "decidedAt" = NOW(),
        "updatedAt" = NOW()
    FROM "campaigns" c
    WHERE c."id" = s."campaignId"
      AND s."status" = 'ACTIVE'::"ReviewSnapshotStatus"
      AND c."status" = 'DRAFT'
      AND s."updatedAt" < ${cutoff}
  `;
}

export async function markSnapshotFailed(
  snapshotId: string,
  errorMessage: string,
  db: DbLike = prisma
): Promise<void> {
  await db.$executeRaw`
    UPDATE "campaign_review_snapshots"
    SET "status" = 'FAILED'::"ReviewSnapshotStatus",
        "errorMessage" = ${errorMessage.slice(0, 1000)},
        "updatedAt" = NOW()
    WHERE "id" = ${snapshotId}
      AND "status" = 'BUILDING'::"ReviewSnapshotStatus"
  `;
}

export async function withdrawActiveSnapshot(
  snapshotId: string,
  reason: string,
  db: DbLike = prisma
): Promise<void> {
  await db.$executeRaw`
    UPDATE "campaign_review_snapshots"
    SET "status" = 'WITHDRAWN'::"ReviewSnapshotStatus",
        "decisionNote" = ${reason.slice(0, 500)},
        "decidedAt" = NOW(),
        "updatedAt" = NOW()
    WHERE "id" = ${snapshotId}
      AND "status" = 'ACTIVE'::"ReviewSnapshotStatus"
  `;
}

export async function withdrawActiveSnapshotForCampaign(
  campaignId: string,
  reason: string,
  db: DbLike = prisma
): Promise<number> {
  return db.$executeRaw`
    UPDATE "campaign_review_snapshots"
    SET "status" = 'WITHDRAWN'::"ReviewSnapshotStatus",
        "decisionNote" = ${reason.slice(0, 500)},
        "decidedAt" = NOW(),
        "updatedAt" = NOW()
    WHERE "campaignId" = ${campaignId}
      AND "status" = 'ACTIVE'::"ReviewSnapshotStatus"
  `;
}

/**
 * Transitions a snapshot conditionally while enforcing `ALLOWED_SNAPSHOT_TRANSITIONS`.
 */
export async function transitionSnapshotStatus(
  tx: Prisma.TransactionClient,
  snapshotId: string,
  to: ReviewSnapshotStatus,
  note?: string,
  decidedById?: string | null
): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ status: ReviewSnapshotStatus }>>`
    SELECT "status"::text AS "status"
    FROM "campaign_review_snapshots"
    WHERE "id" = ${snapshotId}
    FOR UPDATE
  `;
  const current = rows[0]?.status;
  if (!current) {
    throw AppError.notFound("SNAPSHOT_NOT_FOUND", "Review snapshot does not exist.");
  }
  assertValidSnapshotTransition(current, to);

  const isDecision = to === "APPROVED" || to === "REJECTED" || to === "WITHDRAWN";
  await tx.$executeRaw`
    UPDATE "campaign_review_snapshots"
    SET "status" = ${to}::"ReviewSnapshotStatus",
        "decisionNote" = COALESCE(${note ?? null}, "decisionNote"),
        "decidedById" = CASE WHEN ${isDecision} THEN COALESCE(${decidedById ?? null}, "decidedById") ELSE "decidedById" END,
        "decidedAt" = CASE WHEN ${isDecision} THEN NOW() ELSE "decidedAt" END,
        "updatedAt" = NOW()
    WHERE "id" = ${snapshotId}
      AND "status" = ${current}::"ReviewSnapshotStatus"
  `;
}

export interface SnapshotCreateHooks {
  /** Executed after each batch transaction commits. */
  afterBatch?: (batchIndex: number, snapshotId: string) => Promise<void>;
  /** Executed immediately before Stage 3 begins (outside the finalization lock). */
  beforeFinalize?: (snapshotId: string) => Promise<void>;
  /** Executed inside Stage 3 after source FOR SHARE locks & fingerprint check, before activation. */
  afterFinalFingerprintRead?: (snapshotId: string) => Promise<void>;
}

export interface FinalizedSnapshotResult {
  snapshot: ReviewSnapshotMetaDto;
  summary: ReviewPersonalizationSummaryDto;
  configFingerprint: string;
  recipientCount: number;
  stepCount: number;
}

/**
 * Inserts one batch of recipients and their steps using multi-row bulk INSERTs
 * (2 SQL statements per batch instead of 1 + N*steps statements).
 */
async function insertSnapshotBatch(
  tx: Prisma.TransactionClient,
  snapshotId: string,
  slice: SnapshotRecipientRowInput[]
): Promise<void> {
  const recipientValues: Prisma.Sql[] = [];
  const stepValues: Prisma.Sql[] = [];

  for (const row of slice) {
    const recipientId = makeId("crr");
    recipientValues.push(
      Prisma.sql`(
        ${recipientId},
        ${snapshotId},
        ${row.contactId},
        ${row.email}::citext,
        ${row.firstName},
        ${row.lastName},
        ${row.company},
        ${row.title},
        ${row.phone},
        ${row.hotelSegment},
        ${row.contactPersona},
        ${row.personalizationStatus},
        ${row.effectiveGreeting},
        ${JSON.stringify(row.referencedCustomFields)}::jsonb,
        ${row.recipientDigest}
      )`
    );

    for (const step of row.steps) {
      const stepId = makeId("crsstep");
      stepValues.push(
        Prisma.sql`(
          ${stepId},
          ${recipientId},
          ${step.stepIndex},
          ${step.templateId},
          ${step.templateName},
          ${step.templateVersion},
          ${step.assignmentSource},
          ${step.personalizationStatus},
          ${step.missingFields}::text[],
          ${step.fallbackFields}::text[],
          ${step.unresolvedPlaceholders}::text[],
          ${step.stepDigest}
        )`
      );
    }
  }

  if (recipientValues.length > 0) {
    await tx.$executeRaw`
      INSERT INTO "campaign_review_recipients" (
        "id", "snapshotId", "contactId", "email", "firstName", "lastName",
        "company", "title", "phone", "hotelSegment", "contactPersona",
        "personalizationStatus", "effectiveGreeting",
        "referencedCustomFields", "recipientDigest"
      ) VALUES ${Prisma.join(recipientValues)}
    `;
  }

  if (stepValues.length > 0) {
    await tx.$executeRaw`
      INSERT INTO "campaign_review_recipient_steps" (
        "id", "recipientId", "stepIndex", "templateId", "templateName",
        "templateVersion", "assignmentSource", "personalizationStatus",
        "missingFields", "fallbackFields", "unresolvedPlaceholders", "stepDigest"
      ) VALUES ${Prisma.join(stepValues)}
    `;
  }
}

export async function createAndFinalizeReviewSnapshot(params: {
  campaignId: string;
  submittedById: string;
  initialConfigInput: SnapshotConfigInput;
  recipientRows: SnapshotRecipientRowInput[];
  suppressedCount: number;
  invalidTemplateVariables: string[];
  loadLiveConfigInput: (tx: Prisma.TransactionClient) => Promise<SnapshotConfigInput>;
  /**
   * When set, `createAndFinalizeReviewSnapshot` requires the campaign to still be
   * in `DRAFT` inside the locked finalization transaction and invokes this callback
   * atomically before committing (preventing the competing-submission race).
   */
  requireCampaignDraft?: boolean;
  onFinalizeInTx?: (tx: Prisma.TransactionClient, finalized: FinalizedSnapshotResult) => Promise<void>;
  batchSize?: number;
  abandonedBuildAgeMs?: number;
  hooks?: SnapshotCreateHooks;
}): Promise<FinalizedSnapshotResult> {
  const batchSize = Math.max(1, params.batchSize ?? DEFAULT_SNAPSHOT_BATCH_SIZE);
  const abandonedBuildAgeMs = params.abandonedBuildAgeMs ?? DEFAULT_ABANDONED_BUILD_AGE_MS;
  const initialConfigFingerprint = computeConfigFingerprint(params.initialConfigInput);
  const templateConfig = buildSnapshotTemplateConfig(params.initialConfigInput);
  const snapshotId = makeId("crs");

  // Stage 1: Recover abandoned BUILDING rows, allocate submissionVersion atomically, insert BUILDING row
  const { submissionVersion } = await prisma.$transaction(async (tx) => {
    await acquireSnapshotLock(tx, params.campaignId);
    await recoverAbandonedBuildingSnapshots({
      campaignId: params.campaignId,
      maxAgeMs: abandonedBuildAgeMs,
      db: tx,
    });
    await recoverOrphanActiveSnapshots({
      campaignId: params.campaignId,
      maxAgeMs: abandonedBuildAgeMs,
      db: tx,
    });

    const maxRows = await tx.$queryRaw<Array<{ maxVersion: number | null }>>`
      SELECT MAX("submissionVersion")::int AS "maxVersion"
      FROM "campaign_review_snapshots"
      WHERE "campaignId" = ${params.campaignId}
    `;
    const nextVersion = (maxRows[0]?.maxVersion ?? 0) + 1;

    await tx.$executeRaw`
      INSERT INTO "campaign_review_snapshots" (
        "id", "campaignId", "submissionVersion", "configFingerprint",
        "status", "submittedById", "templateConfig", "createdAt", "updatedAt"
      ) VALUES (
        ${snapshotId},
        ${params.campaignId},
        ${nextVersion},
        ${initialConfigFingerprint},
        'BUILDING'::"ReviewSnapshotStatus",
        ${params.submittedById},
        ${JSON.stringify(templateConfig)}::jsonb,
        NOW(),
        NOW()
      )
    `;

    return { submissionVersion: nextVersion };
  });

  // Stage 2: Bulk-insert recipient and step rows in batches while snapshot remains BUILDING
  try {
    const totalBatches = Math.max(1, Math.ceil(params.recipientRows.length / batchSize));
    for (let batchIdx = 0; batchIdx < totalBatches; batchIdx++) {
      const slice = params.recipientRows.slice(batchIdx * batchSize, (batchIdx + 1) * batchSize);
      if (slice.length > 0) {
        await prisma.$transaction(async (tx) => {
          const statusRows = await tx.$queryRaw<Array<{ status: string }>>`
            SELECT "status"::text AS "status"
            FROM "campaign_review_snapshots"
            WHERE "id" = ${snapshotId}
            FOR UPDATE
          `;
          if (statusRows[0]?.status !== "BUILDING") {
            throw AppError.conflict(
              "SNAPSHOT_NOT_BUILDING",
              "Review snapshot is no longer in BUILDING state."
            );
          }

          await insertSnapshotBatch(tx, snapshotId, slice);

          await tx.$executeRaw`
            UPDATE "campaign_review_snapshots"
            SET "updatedAt" = NOW()
            WHERE "id" = ${snapshotId}
              AND "status" = 'BUILDING'::"ReviewSnapshotStatus"
          `;
        });
      }

      if (params.hooks?.afterBatch) {
        await params.hooks.afterBatch(batchIdx, snapshotId);
      }
    }

    if (params.hooks?.beforeFinalize) {
      await params.hooks.beforeFinalize(snapshotId);
    }

    // Stage 3: Atomic locked finalization + FOR SHARE stale check + DB hash/summary + optional campaign transition
    const outcome = await prisma.$transaction(async (tx) => {
      await acquireSnapshotLock(tx, params.campaignId);

      // Lock campaign row first when coordinating DRAFT -> PENDING_APPROVAL transition
      if (params.requireCampaignDraft) {
        const campRows = await tx.$queryRaw<Array<{ status: string }>>`
          SELECT "status"::text AS "status"
          FROM "campaigns"
          WHERE "id" = ${params.campaignId}
          FOR UPDATE
        `;
        if (campRows[0]?.status !== "DRAFT") {
          // Losing submission: fail ONLY our own BUILDING snapshot; NEVER touch the winning ACTIVE snapshot
          await markSnapshotFailed(
            snapshotId,
            "Campaign is no longer in DRAFT status (another submission won).",
            tx
          );
          return {
            ok: false as const,
            error: AppError.conflict("INVALID_STATUS", "Only drafts can be submitted for approval."),
          };
        }
      }

      const statusRows = await tx.$queryRaw<Array<{ status: string }>>`
        SELECT "status"::text AS "status"
        FROM "campaign_review_snapshots"
        WHERE "id" = ${snapshotId}
        FOR UPDATE
      `;
      if (statusRows[0]?.status !== "BUILDING") {
        throw AppError.conflict(
          "SNAPSHOT_NOT_BUILDING",
          "Review snapshot cannot be finalized because it is no longer BUILDING."
        );
      }

      // Lock all mutable source rows FOR SHARE so concurrent edits block until activation commits
      await lockSourceRowsForShare(tx, params.campaignId, params.initialConfigInput.contactListId);

      const liveConfigInput = await params.loadLiveConfigInput(tx);
      const liveFingerprint = computeConfigFingerprint(liveConfigInput);
      if (liveFingerprint !== initialConfigFingerprint) {
        const msg =
          "STALE_DURING_BUILD: Campaign configuration, templates, rules, overrides, list membership, or contacts changed while building the review snapshot.";
        await markSnapshotFailed(snapshotId, msg, tx);
        return {
          ok: false as const,
          error: AppError.conflict("REVIEW_STALE", "Campaign inputs changed during submission. Please retry."),
        };
      }

      if (params.hooks?.afterFinalFingerprintRead) {
        await params.hooks.afterFinalFingerprintRead(snapshotId);
      }

      // Reconcile counts in PostgreSQL and compute canonical snapshotHash via keyset streaming
      const aggRows = await tx.$queryRaw<
        Array<{
          total: number;
          readyCount: number;
          fallbackCount: number;
          missingCount: number;
        }>
      >`
        SELECT
          COUNT(*)::int AS "total",
          COUNT(*) FILTER (WHERE "personalizationStatus" = 'READY')::int AS "readyCount",
          COUNT(*) FILTER (WHERE "personalizationStatus" = 'FALLBACK')::int AS "fallbackCount",
          COUNT(*) FILTER (WHERE "personalizationStatus" = 'MISSING')::int AS "missingCount"
        FROM "campaign_review_recipients"
        WHERE "snapshotId" = ${snapshotId}
      `;
      const countAgg = aggRows[0] ?? { total: 0, readyCount: 0, fallbackCount: 0, missingCount: 0 };
      if (countAgg.total !== params.recipientRows.length) {
        const msg = `RECONCILIATION_MISMATCH: expected ${params.recipientRows.length} recipient rows, found ${countAgg.total}.`;
        await markSnapshotFailed(snapshotId, msg, tx);
        return {
          ok: false as const,
          error: AppError.conflict("SNAPSHOT_INCOMPLETE", "Review snapshot row count failed reconciliation."),
        };
      }
      const snapshotHash = await computeSnapshotHashStream(tx, snapshotId, initialConfigFingerprint, batchSize);
      const agg = { ...countAgg, snapshotHash };

      const stepAggRows = await tx.$queryRaw<
        Array<{ stepCount: number; unresolvedSteps: number }>
      >`
        SELECT
          COUNT(*)::int AS "stepCount",
          COUNT(*) FILTER (WHERE cardinality(s."unresolvedPlaceholders") > 0)::int AS "unresolvedSteps"
        FROM "campaign_review_recipient_steps" s
        INNER JOIN "campaign_review_recipients" r ON r."id" = s."recipientId"
        WHERE r."snapshotId" = ${snapshotId}
      `;
      const stepAgg = stepAggRows[0] ?? { stepCount: 0, unresolvedSteps: 0 };

      const summary: ReviewPersonalizationSummaryDto = {
        total: agg.total,
        fullyPersonalized: agg.readyCount,
        usingFallback: agg.fallbackCount,
        missingRequired: agg.missingCount,
        unresolvedPlaceholders: stepAgg.unresolvedSteps,
        suppressed: params.suppressedCount,
        invalidTemplateVariables: params.invalidTemplateVariables,
      };

      // Supersede any prior ACTIVE snapshot on this DRAFT campaign before activating this one
      await tx.$executeRaw`
        UPDATE "campaign_review_snapshots"
        SET "status" = 'SUPERSEDED'::"ReviewSnapshotStatus",
            "updatedAt" = NOW()
        WHERE "campaignId" = ${params.campaignId}
          AND "status" = 'ACTIVE'::"ReviewSnapshotStatus"
          AND "id" <> ${snapshotId}
      `;

      const submittedAt = new Date();
      const updatedCount = await tx.$executeRaw`
        UPDATE "campaign_review_snapshots"
        SET "status" = 'ACTIVE'::"ReviewSnapshotStatus",
            "snapshotHash" = ${agg.snapshotHash},
            "summary" = ${JSON.stringify(summary)}::jsonb,
            "submittedAt" = ${submittedAt},
            "updatedAt" = NOW()
        WHERE "id" = ${snapshotId}
          AND "status" = 'BUILDING'::"ReviewSnapshotStatus"
      `;
      if (updatedCount !== 1) {
        throw AppError.conflict("SNAPSHOT_FINALIZE_FAILED", "Failed to activate review snapshot.");
      }

      const finalized: FinalizedSnapshotResult = {
        snapshot: {
          id: snapshotId,
          campaignId: params.campaignId,
          submissionVersion,
          snapshotHash: agg.snapshotHash,
          status: "ACTIVE" as ReviewSnapshotStatus,
          submittedById: params.submittedById,
          submittedAt: submittedAt.toISOString(),
          decidedById: null,
          decidedAt: null,
          decisionNote: null,
        },
        summary,
        configFingerprint: initialConfigFingerprint,
        recipientCount: agg.total,
        stepCount: stepAgg.stepCount,
      };

      if (params.onFinalizeInTx) {
        await params.onFinalizeInTx(tx, finalized);
      }

      return { ok: true as const, result: finalized };
    });

    if (!outcome.ok) {
      throw outcome.error;
    }
    return outcome.result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await markSnapshotFailed(snapshotId, msg).catch(() => undefined);
    throw err;
  }
}

export async function getSnapshotById(snapshotId: string, db: DbLike = prisma) {
  const rows = await db.$queryRaw<
    Array<{
      id: string;
      campaignId: string;
      submissionVersion: number;
      snapshotHash: string | null;
      configFingerprint: string;
      status: ReviewSnapshotStatus;
      submittedById: string | null;
      submittedAt: Date | null;
      decidedById: string | null;
      decidedAt: Date | null;
      decisionNote: string | null;
      errorMessage: string | null;
      summary: ReviewPersonalizationSummaryDto | null;
      createdAt: Date;
      updatedAt: Date;
    }>
  >`
    SELECT
      "id", "campaignId", "submissionVersion", "snapshotHash", "configFingerprint",
      "status"::text AS "status", "submittedById", "submittedAt",
      "decidedById", "decidedAt", "decisionNote", "errorMessage",
      "summary", "createdAt", "updatedAt"
    FROM "campaign_review_snapshots"
    WHERE "id" = ${snapshotId}
  `;
  return rows[0] ?? null;
}

export interface SnapshotFullRow {
  id: string;
  campaignId: string;
  submissionVersion: number;
  snapshotHash: string | null;
  configFingerprint: string;
  status: ReviewSnapshotStatus;
  submittedById: string | null;
  submittedAt: Date | null;
  decidedById: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  templateConfig: ReturnType<typeof buildSnapshotTemplateConfig>;
  summary: ReviewPersonalizationSummaryDto | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Fetches the latest snapshot for a campaign matching the given statuses
 * (e.g. `['ACTIVE']` for approval, or `['ACTIVE', 'APPROVED']` for review UI).
 */
export async function getLatestSnapshotForCampaign(
  campaignId: string,
  statuses: ReviewSnapshotStatus[],
  db: DbLike = prisma
): Promise<SnapshotFullRow | null> {
  if (statuses.length === 0) return null;
  const statusValues = statuses.map((s) => Prisma.sql`${s}::"ReviewSnapshotStatus"`);
  const rows = await db.$queryRaw<SnapshotFullRow[]>`
    SELECT
      "id", "campaignId", "submissionVersion", "snapshotHash", "configFingerprint",
      "status"::text AS "status", "submittedById", "submittedAt",
      "decidedById", "decidedAt", "decisionNote", "templateConfig",
      "summary", "createdAt", "updatedAt"
    FROM "campaign_review_snapshots"
    WHERE "campaignId" = ${campaignId}
      AND "status" IN (${Prisma.join(statusValues)})
    ORDER BY "submissionVersion" DESC
    LIMIT 1
  `;
  return rows[0] ?? null;
}

export async function getSnapshotRecipientMergeInputs(
  snapshotId: string,
  email: string,
  db: DbLike = prisma
) {
  const rows = await db.$queryRaw<
    Array<{
      contactId: string | null;
      email: string;
      firstName: string | null;
      lastName: string | null;
      company: string | null;
      title: string | null;
      phone: string | null;
      hotelSegment: string | null;
      contactPersona: string | null;
      referencedCustomFields: Record<string, string> | null;
    }>
  >`
    SELECT
      "contactId", "email"::text AS "email", "firstName", "lastName",
      "company", "title", "phone", "hotelSegment", "contactPersona",
      "referencedCustomFields"
    FROM "campaign_review_recipients"
    WHERE "snapshotId" = ${snapshotId}
      AND lower("email"::text) = ${email.toLowerCase()}
    LIMIT 1
  `;
  return rows[0] ?? null;
}

export async function getSnapshotFirstRecipientForPreview(
  snapshotId: string,
  db: DbLike = prisma
) {
  const rows = await db.$queryRaw<
    Array<{
      contactId: string | null;
      email: string;
      firstName: string | null;
      lastName: string | null;
      company: string | null;
      title: string | null;
      phone: string | null;
      hotelSegment: string | null;
      contactPersona: string | null;
      referencedCustomFields: Record<string, string> | null;
    }>
  >`
    SELECT
      "contactId", "email"::text AS "email", "firstName", "lastName",
      "company", "title", "phone", "hotelSegment", "contactPersona",
      "referencedCustomFields"
    FROM "campaign_review_recipients"
    WHERE "snapshotId" = ${snapshotId}
    ORDER BY lower("email"::text) ASC, "id" ASC
    LIMIT 1
  `;
  return rows[0] ?? null;
}

/**
 * Keyset-paginated batch reader over snapshot recipients + Step 0 assignment rows.
 * Avoids loading all 50,000 rows into memory at once during approval/materialization.
 */
export async function* iterateSnapshotRecipientBatches(
  snapshotId: string,
  batchSize = DEFAULT_SNAPSHOT_BATCH_SIZE,
  db: DbLike = prisma
) {
  let lastEmail: string | null = null;
  let lastId: string | null = null;

  for (;;) {
    const batch: Array<{
      id: string;
      contactId: string | null;
      email: string;
      firstName: string | null;
      lastName: string | null;
      company: string | null;
      title: string | null;
      phone: string | null;
      hotelSegment: string | null;
      contactPersona: string | null;
      personalizationStatus: ReviewPersonalizationStatus;
      effectiveGreeting: string;
      referencedCustomFields: Record<string, string> | null;
      step0TemplateId: string;
      step0TemplateName: string;
      step0TemplateVersion: number;
      step0AssignmentSource: string;
      step0MissingFields: string[];
      step0UnresolvedPlaceholders: string[];
    }> =
      lastEmail === null
        ? await db.$queryRaw`
            SELECT
              r."id", r."contactId", r."email"::text AS "email",
              r."firstName", r."lastName", r."company", r."title",
              r."phone", r."hotelSegment", r."contactPersona",
              r."personalizationStatus", r."effectiveGreeting", r."referencedCustomFields",
              s."templateId" AS "step0TemplateId",
              s."templateName" AS "step0TemplateName",
              s."templateVersion" AS "step0TemplateVersion",
              s."assignmentSource" AS "step0AssignmentSource",
              s."missingFields" AS "step0MissingFields",
              s."unresolvedPlaceholders" AS "step0UnresolvedPlaceholders"
            FROM "campaign_review_recipients" r
            INNER JOIN "campaign_review_recipient_steps" s
              ON s."recipientId" = r."id" AND s."stepIndex" = 0
            WHERE r."snapshotId" = ${snapshotId}
            ORDER BY lower(r."email"::text) ASC, r."id" ASC
            LIMIT ${batchSize}
          `
        : await db.$queryRaw`
            SELECT
              r."id", r."contactId", r."email"::text AS "email",
              r."firstName", r."lastName", r."company", r."title",
              r."phone", r."hotelSegment", r."contactPersona",
              r."personalizationStatus", r."effectiveGreeting", r."referencedCustomFields",
              s."templateId" AS "step0TemplateId",
              s."templateName" AS "step0TemplateName",
              s."templateVersion" AS "step0TemplateVersion",
              s."assignmentSource" AS "step0AssignmentSource",
              s."missingFields" AS "step0MissingFields",
              s."unresolvedPlaceholders" AS "step0UnresolvedPlaceholders"
            FROM "campaign_review_recipients" r
            INNER JOIN "campaign_review_recipient_steps" s
              ON s."recipientId" = r."id" AND s."stepIndex" = 0
            WHERE r."snapshotId" = ${snapshotId}
              AND (lower(r."email"::text), r."id") > (${lastEmail}, ${lastId!})
            ORDER BY lower(r."email"::text) ASC, r."id" ASC
            LIMIT ${batchSize}
          `;

    if (batch.length === 0) break;
    yield batch;
    const tail = batch[batch.length - 1]!;
    lastEmail = tail.email.toLowerCase();
    lastId = tail.id;
    if (batch.length < batchSize) break;
  }
}

export async function getSnapshotRecipientsForApproval(
  snapshotId: string,
  db: DbLike = prisma
) {
  return db.$queryRaw<
    Array<{
      id: string;
      contactId: string | null;
      email: string;
      firstName: string | null;
      lastName: string | null;
      company: string | null;
      title: string | null;
      phone: string | null;
      hotelSegment: string | null;
      contactPersona: string | null;
      personalizationStatus: ReviewPersonalizationStatus;
      effectiveGreeting: string;
      referencedCustomFields: Record<string, string> | null;
      step0TemplateId: string;
      step0TemplateName: string;
      step0TemplateVersion: number;
      step0AssignmentSource: string;
      step0MissingFields: string[];
      step0UnresolvedPlaceholders: string[];
    }>
  >`
    SELECT
      r."id", r."contactId", r."email"::text AS "email",
      r."firstName", r."lastName", r."company", r."title",
      r."phone", r."hotelSegment", r."contactPersona",
      r."personalizationStatus", r."effectiveGreeting", r."referencedCustomFields",
      s."templateId" AS "step0TemplateId",
      s."templateName" AS "step0TemplateName",
      s."templateVersion" AS "step0TemplateVersion",
      s."assignmentSource" AS "step0AssignmentSource",
      s."missingFields" AS "step0MissingFields",
      s."unresolvedPlaceholders" AS "step0UnresolvedPlaceholders"
    FROM "campaign_review_recipients" r
    INNER JOIN "campaign_review_recipient_steps" s
      ON s."recipientId" = r."id" AND s."stepIndex" = 0
    WHERE r."snapshotId" = ${snapshotId}
    ORDER BY lower(r."email"::text) ASC, r."id" ASC
  `;
}

export async function getSnapshotAudiencePage(
  snapshotId: string,
  opts: {
    page: number;
    pageSize: number;
    search: string;
    filter: "all" | "ready" | "fallback" | "missing" | "suppressed";
    suppressedEmails?: string[];
  },
  db: DbLike = prisma
) {
  const page = Math.max(1, opts.page);
  const pageSize = Math.min(100, Math.max(1, opts.pageSize));
  const conditions: Prisma.Sql[] = [Prisma.sql`r."snapshotId" = ${snapshotId}`];

  if (opts.filter === "ready") {
    conditions.push(Prisma.sql`r."personalizationStatus" = 'READY'`);
  } else if (opts.filter === "fallback") {
    conditions.push(Prisma.sql`r."personalizationStatus" = 'FALLBACK'`);
  } else if (opts.filter === "missing") {
    conditions.push(Prisma.sql`r."personalizationStatus" = 'MISSING'`);
  } else if (opts.filter === "suppressed") {
    const list = (opts.suppressedEmails ?? []).map((e) => e.toLowerCase());
    if (list.length === 0) {
      return { total: 0, page: 1, pageSize, totalPages: 1, items: [] };
    }
    conditions.push(Prisma.sql`lower(r."email"::text) IN (${Prisma.join(list.map((e) => Prisma.sql`${e}`))})`);
  }

  if (opts.search) {
    const like = `%${opts.search.toLowerCase()}%`;
    conditions.push(
      Prisma.sql`(
        lower(r."email"::text) LIKE ${like}
        OR lower(COALESCE(r."firstName", '')) LIKE ${like}
        OR lower(COALESCE(r."lastName", '')) LIKE ${like}
        OR lower(COALESCE(r."company", '')) LIKE ${like}
        OR lower(COALESCE(r."title", '')) LIKE ${like}
      )`
    );
  }

  const whereSql = Prisma.join(conditions, " AND ");
  const countRows = await db.$queryRaw<Array<{ total: number }>>`
    SELECT COUNT(*)::int AS "total"
    FROM "campaign_review_recipients" r
    WHERE ${whereSql}
  `;
  const total = countRows[0]?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, totalPages);
  const offset = (safePage - 1) * pageSize;

  const items = await db.$queryRaw<
    Array<{
      id: string;
      contactId: string | null;
      email: string;
      firstName: string | null;
      lastName: string | null;
      company: string | null;
      title: string | null;
      personalizationStatus: ReviewPersonalizationStatus;
      effectiveGreeting: string;
      missingFields: string[];
      fallbackFields: string[];
      unresolvedPlaceholders: string[];
    }>
  >`
    SELECT
      r."id", r."contactId", r."email"::text AS "email",
      r."firstName", r."lastName", r."company", r."title",
      r."personalizationStatus", r."effectiveGreeting",
      COALESCE(s."missingFields", ARRAY[]::text[]) AS "missingFields",
      COALESCE(s."fallbackFields", ARRAY[]::text[]) AS "fallbackFields",
      COALESCE(s."unresolvedPlaceholders", ARRAY[]::text[]) AS "unresolvedPlaceholders"
    FROM "campaign_review_recipients" r
    LEFT JOIN "campaign_review_recipient_steps" s
      ON s."recipientId" = r."id" AND s."stepIndex" = 0
    WHERE ${whereSql}
    ORDER BY lower(r."email"::text) ASC, r."id" ASC
    LIMIT ${pageSize} OFFSET ${offset}
  `;

  return { total, page: safePage, pageSize, totalPages, items };
}

export { SUPPRESSION_REASON_LABELS };
export type { SequenceStepTemplateEntry };

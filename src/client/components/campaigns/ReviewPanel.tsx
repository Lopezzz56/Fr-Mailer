// Minimal, high-clarity pre-approval review for Founder / Founder Office.
// Shows campaign overview, complete step-by-step email sequence preview for real recipients,
// validation blockers, and simplified organisation-wide screening below.
import { useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, ArrowRight, CheckCircle2, Paperclip } from "lucide-react";
import type { CampaignReviewDto } from "@shared/types";
import { DAY_LABELS } from "@shared/scheduling";
import { formatDateTime, num, plural } from "../../lib/format";
import { cn } from "../../lib/cn";
import { useMailbox } from "../../lib/queries";
import { Panel } from "../ui/Card";
import { Badge } from "../ui/Badge";
import { Callout } from "../ui/Feedback";
import { SelectField } from "../ui/Field";
import { EmailPreview } from "../email/EmailPreview";
import { RecipientScreeningPanel } from "./RecipientScreeningPanel";
import { ReviewAudienceAndTemplatesPanel } from "./ReviewAudienceAndTemplatesPanel";

function formatAllowedDays(days?: number[]): string | null {
  if (!days?.length) return null;
  if (days.length === 5 && [1, 2, 3, 4, 5].every((d) => days.includes(d))) return "Mon–Fri";
  if (days.length === 7) return "Every day";
  return DAY_LABELS.filter((d) => days.includes(d.day)).map((d) => d.short).join(", ");
}

function IssueList<T extends { email: string }>({ title, items, render }: { title: string; items: T[]; render: (item: T) => string }) {
  const [expanded, setExpanded] = useState(false);
  if (!items.length) return null;
  const shown = expanded ? items : items.slice(0, 5);
  return (
    <div>
      <p className="mb-1.5 text-xs font-medium text-ink">{title}</p>
      <ul className="divide-y divide-line rounded-lg border border-line">
        {shown.map((i) => (
          <li key={i.email} className="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
            <span className="truncate text-ink">{i.email}</span>
            <span className="shrink-0 text-ink-subtle">{render(i)}</span>
          </li>
        ))}
      </ul>
      {items.length > 5 && (
        <button className="link mt-1.5 text-xs" onClick={() => setExpanded((e) => !e)}>
          {expanded ? "Show fewer" : `Show all ${num(items.length)}`}
        </button>
      )}
    </div>
  );
}

export function ReviewPanel({
  review,
  campaignName,
  fromLine,
  replyTo,
  initialSendAt,
  timezone,
  mailboxId,
  campaignId,
}: {
  review: CampaignReviewDto;
  campaignName?: string;
  fromLine: string;
  replyTo?: string;
  initialSendAt?: string | null;
  timezone?: string;
  mailboxId?: string | null;
  campaignId?: string;
}) {
  const [sampleIndex, setSampleIndex] = useState(0);
  const [activeStepIndex, setActiveStepIndex] = useState(0);
  const sample = review.sample[sampleIndex] ?? review.sample[0];
  const skipped = review.total - review.ready;
  const mailbox = useMailbox();

  const assignedMailbox = mailboxId
    ? (mailbox.data?.data.allMailboxes?.find((m) => m.id === mailboxId) ??
       mailbox.data?.data.accessibleMailboxes?.find((m) => m.id === mailboxId))
    : undefined;
  const mailboxEmail = assignedMailbox?.email || mailbox.data?.data.smtp.fromEmail || mailbox.data?.data.smtp.user || "";
  const mailboxDomain = mailboxEmail.includes("@") ? mailboxEmail.split("@")[1]?.toLowerCase() : "";
  const senderEmailMatch = fromLine.match(/<([^>]+)>/);
  const senderEmail = senderEmailMatch ? senderEmailMatch[1] : fromLine;
  const senderDomain = senderEmail && senderEmail.includes("@") ? senderEmail.split("@")[1]?.toLowerCase() : "";
  const isDomainMismatch = Boolean(mailboxDomain && senderDomain && mailboxDomain !== senderDomain);

  const steps = sample?.sequencePreviews?.length
    ? sample.sequencePreviews
    : (review.sequenceSummary ?? []).map((st) => ({
        stepIndex: st.stepIndex,
        label: st.stepIndex === 0 ? "Main email" : `Follow-up ${st.stepIndex}`,
        templateId: st.templateId,
        templateName: st.templateName,
        templateVersion: st.templateVersion,
        delayDays: st.delayDays,
        delayBusinessDaysOnly: st.delayBusinessDaysOnly,
        preferredTime: undefined as string | undefined,
        allowedDays: undefined as number[] | undefined,
        subject: st.stepIndex === 0 ? (sample?.subject ?? "") : "",
        html: st.stepIndex === 0 ? (sample?.html ?? "") : "",
        text: st.stepIndex === 0 ? (sample?.text ?? "") : "",
        attachments: st.stepIndex === 0 ? (sample?.attachments ?? []) : [],
        missingFields: st.stepIndex === 0 ? (sample?.missingFields ?? []) : [],
        error: undefined as string | undefined,
      }));

  const currentStep = steps.find((s) => s.stepIndex === activeStepIndex) ?? steps[0];
  const hasIssues =
    review.missingFields.length > 0 ||
    review.suppressed.length > 0 ||
    (review.invalid?.length ?? 0) > 0 ||
    (review.risky?.length ?? 0) > 0 ||
    (review.unknown?.length ?? 0) > 0;

  return (
    <div className="space-y-6">
      {/* A. Campaign Overview — clean typography & whitespace, minimal borders */}
      <div className="rounded-xl border border-line bg-surface p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2 pb-4 border-b border-line/70">
          <div>
            {campaignName && <h2 className="text-base font-semibold text-ink">{campaignName}</h2>}
            <p className="mt-0.5 text-xs text-ink-subtle">
              Review sender, schedule, complete email sequence, and recipients before approving.
              {review.submissionVersion ? (
                <span className="ml-2 inline-flex items-center rounded bg-surface-muted px-1.5 py-0.5 text-[10px] font-medium text-ink-muted">
                  Snapshot v{review.submissionVersion}
                </span>
              ) : null}
            </p>
          </div>
          <div className="text-right">
            <span className="text-lg font-semibold text-ink tabular">{num(review.ready)}</span>
            <span className="ml-1.5 text-xs text-ink-subtle">of {num(review.total)} recipients ready</span>
          </div>
        </div>

        <dl className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3 text-xs">
          <div>
            <dt className="text-ink-subtle">Sender</dt>
            <dd className="mt-0.5 font-medium text-ink truncate" title={fromLine}>{fromLine}</dd>
            {replyTo && <dd className="text-ink-subtle truncate">Reply-To: {replyTo}</dd>}
          </div>
          <div>
            <dt className="text-ink-subtle">Scheduled start</dt>
            <dd className="mt-0.5 font-medium text-ink">
              {initialSendAt ? (
                <span>{formatDateTime(initialSendAt)}</span>
              ) : (
                <span className="text-amber-700">Starts immediately (not scheduled)</span>
              )}
            </dd>
            <dd className="text-ink-subtle">{timezone || "Asia/Kolkata"}</dd>
          </div>
          <div>
            <dt className="text-ink-subtle">Sequence & checks</dt>
            <dd className="mt-0.5 font-medium text-ink">
              {plural(steps.length || 1, "email step")}
              {review.assignmentMode === "RULE_BASED" ? " · Rule-based" : ""}
            </dd>
            <dd className="text-ink-subtle">
              {skipped > 0 ? `${num(skipped)} skipped` : "No skipped recipients"}
              {review.verificationCounts && review.verificationCounts.invalid > 0
                ? ` · ${num(review.verificationCounts.invalid)} invalid`
                : ""}
            </dd>
          </div>
        </dl>

        {review.templateErrors.length > 0 && (
          <Callout tone="danger" title="Approval blocked — sequence or template errors" className="mt-4">
            {review.templateErrors.join(" ")}
          </Callout>
        )}
        {isDomainMismatch && (
          <Callout tone="warning" title="Sender identity mismatch" className="mt-4">
            <span className="inline-flex items-center gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              Campaign sender <span className="font-mono">{senderEmail}</span> does not match mailbox <span className="font-mono">{mailboxEmail}</span>.
            </span>
          </Callout>
        )}
        {review.total === 0 && (
          <Callout tone="warning" title="The list is empty" className="mt-4">
            Add contacts to the list before submitting.
          </Callout>
        )}
        {review.total > 0 && skipped === 0 && review.templateErrors.length === 0 && (
          <p className="mt-4 flex items-center gap-1.5 text-xs text-success">
            <CheckCircle2 className="h-3.5 w-3.5" />
            All {num(review.total)} recipients and {plural(steps.length || 1, "sequence step")} passed validation.
          </p>
        )}
      </div>

      {/* B & C. Complete Email Sequence + Real Recipient Preview */}
      {sample && currentStep && (
        <Panel
          title="Email sequence preview"
          description="Switch steps to inspect the exact subject, body, and timing for each email before approving."
          actions={
            review.sample.length > 1 && (
              <SelectField
                aria-label="Preview recipient"
                value={String(sampleIndex)}
                onChange={(e) => setSampleIndex(Number(e.target.value))}
                options={review.sample.map((s, i) => ({ value: String(i), label: s.email }))}
                className="w-64"
              />
            )
          }
        >
          {/* Clean horizontal step timeline */}
          <div className="mb-5 flex items-center gap-1.5 overflow-x-auto pb-1">
            {steps.map((st, idx) => {
              const active = st.stepIndex === currentStep.stepIndex;
              return (
                <div key={st.stepIndex} className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => setActiveStepIndex(st.stepIndex)}
                    className={cn(
                      "rounded-lg px-3 py-1.5 text-xs transition-colors text-left border",
                      active
                        ? "border-brand bg-brand/8 text-ink font-medium"
                        : "border-transparent bg-surface-muted/50 text-ink-subtle hover:text-ink hover:bg-surface-muted"
                    )}
                  >
                    <div>{st.label}</div>
                    <div className="text-[10px] font-normal text-ink-faint">
                      {st.stepIndex === 0
                        ? "Day 0"
                        : `+${st.delayDays} ${st.delayBusinessDaysOnly ? "bus." : "cal."} day${st.delayDays === 1 ? "" : "s"}`}
                    </div>
                  </button>
                  {idx < steps.length - 1 && <ArrowRight className="h-3.5 w-3.5 text-ink-faint shrink-0" />}
                </div>
              );
            })}
          </div>

          {/* Step metadata line (clean, single row, no clutter) */}
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-subtle">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-ink">{currentStep.templateName}</span>
              {currentStep.templateVersion > 0 && <span>v{currentStep.templateVersion}</span>}
              {currentStep.stepIndex === 0 && sample.assignmentSource === "OVERRIDE" && (
                <Badge tone="brand">Manual Override</Badge>
              )}
              {currentStep.stepIndex === 0 && sample.assignmentSource === "RULE" && (
                <Badge tone="info">Rule-based</Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {currentStep.stepIndex > 0 && (
                <span>
                  {currentStep.preferredTime ? `At ${currentStep.preferredTime}` : "Default time"}
                  {formatAllowedDays(currentStep.allowedDays) ? ` · ${formatAllowedDays(currentStep.allowedDays)}` : ""}
                </span>
              )}
              {currentStep.attachments.length > 0 && (
                <span className="inline-flex items-center gap-1">
                  <Paperclip className="h-3 w-3" />
                  {currentStep.attachments.join(", ")}
                </span>
              )}
            </div>
          </div>

          {currentStep.error && (
            <Callout tone="danger" className="mb-3">{currentStep.error}</Callout>
          )}
          {currentStep.missingFields.length > 0 && (
            <Callout tone="warning" className="mb-3">
              Missing merge fields for {sample.email}: {currentStep.missingFields.join(", ")}.
            </Callout>
          )}
          {currentStep.stepIndex === 0 && sample.assignmentSource === "OVERRIDE" && sample.assignmentReason && (
            <p className="mb-3 text-xs text-ink-subtle italic">{sample.assignmentReason}</p>
          )}

          <EmailPreview
            from={fromLine}
            to={sample.email}
            subject={currentStep.subject}
            html={currentStep.html}
            text={currentStep.text}
          />
        </Panel>
      )}

      {/* Legacy rule-based assignment breakdown (ONLY shown for legacy campaigns with rules) */}
      {review.assignmentMode === "RULE_BASED" && review.templateBreakdown.length > 0 && (
        <Panel title="Rule-based recipient assignment" description="Legacy campaign using explicit targeting rules.">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {review.templateBreakdown.map((tb) => {
              const pct = Math.round((tb.count / Math.max(1, review.ready)) * 100);
              return (
                <div key={tb.templateId} className="flex items-center justify-between rounded-lg border border-line px-3 py-2 text-xs">
                  <span className="font-medium text-ink truncate" title={tb.templateName}>
                    {tb.templateName}{tb.isFallback ? " (Fallback)" : ""}
                  </span>
                  <span className="shrink-0 text-ink-subtle">{plural(tb.count, "recipient")} ({pct}%)</span>
                </div>
              );
            })}
          </div>
        </Panel>
      )}

      {/* Progressive disclosure for validation/delivery issues */}
      {hasIssues && (
        <details className="rounded-xl border border-line bg-surface">
          <summary className="cursor-pointer px-5 py-3 text-xs font-medium text-ink hover:bg-surface-muted/30">
            Delivery & validation issues ({num(
              review.missingFields.length +
              review.suppressed.length +
              (review.invalid?.length ?? 0) +
              (review.risky?.length ?? 0) +
              (review.unknown?.length ?? 0)
            )})
          </summary>
          <div className="grid gap-4 border-t border-line p-5 lg:grid-cols-2">
            <IssueList title="Missing information" items={review.missingFields} render={(i) => `missing ${i.fields.join(", ")}`} />
            <IssueList title="Suppressed (won't be emailed)" items={review.suppressed} render={(i) => i.reason.replace("Suppressed: ", "")} />
            {(review.invalid?.length ?? 0) > 0 && (
              <IssueList title="Invalid / Hard-bounced (blocked)" items={review.invalid!} render={(i) => i.reason} />
            )}
            {(review.risky?.length ?? 0) > 0 && (
              <IssueList title="Risky addresses" items={review.risky!} render={(i) => i.reason} />
            )}
            {(review.unknown?.length ?? 0) > 0 && (
              <IssueList title="Unknown verification" items={review.unknown!} render={(i) => i.reason} />
            )}
            {review.missingFields.length > 0 && (
              <p className="text-xs text-ink-subtle lg:col-span-2">
                Fix contact details in <Link to="/contacts" className="link">Contacts</Link>, or add fallbacks in the template.
              </p>
            )}
          </div>
        </details>
      )}

      {/* D. Submitted audience & personalization validation */}
      {campaignId && <ReviewAudienceAndTemplatesPanel campaignId={campaignId} />}

      {/* E. Simplified recipient screening table */}
      {campaignId && <RecipientScreeningPanel campaignId={campaignId} />}
    </div>
  );
}

import { useMemo } from "react";
import { Calendar, Clock, Globe } from "lucide-react";
import {
  COMMON_TIMEZONES,
  DAY_LABELS,
  DEFAULT_ALLOWED_DAYS,
  DEFAULT_ORG_TIMEZONE,
  buildSchedulePreview,
  getZonedParts,
  zonedWallTimeToUtc,
  type CampaignScheduleConfig,
  type CampaignScheduleStepConfig,
} from "@shared/scheduling";
import type { SequenceStepDto } from "@shared/types";

export function buildDefaultScheduleConfig(
  sequenceSteps: SequenceStepDto[] | undefined,
  existing?: CampaignScheduleConfig | null
): CampaignScheduleConfig {
  const timezone = existing?.timezone || DEFAULT_ORG_TIMEZONE;
  const followUpSteps = (sequenceSteps ?? []).filter((s) => s.stepIndex > 0).sort((a, b) => a.stepIndex - b.stepIndex);
  const existingMap = new Map((existing?.steps ?? []).map((s) => [s.stepIndex, s]));

  const steps: CampaignScheduleStepConfig[] = followUpSteps.map((st) => {
    const prev = existingMap.get(st.stepIndex);
    return {
      stepIndex: st.stepIndex,
      delayDays: prev?.delayDays ?? st.delayDays,
      delayBusinessDaysOnly: prev?.delayBusinessDaysOnly ?? st.delayBusinessDaysOnly,
      preferredTime: prev?.preferredTime ?? "10:00",
      allowedDays: prev?.allowedDays?.length ? prev.allowedDays : [...DEFAULT_ALLOWED_DAYS],
    };
  });

  return {
    timezone,
    initialSendAt: existing?.initialSendAt ?? null,
    endDate: existing?.endDate ?? null,
    steps,
  };
}

function toDateInputInZone(iso: string | null | undefined, timeZone: string): { date: string; time: string } {
  if (!iso) return { date: "", time: "" };
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { date: "", time: "" };
  const p = getZonedParts(d, timeZone);
  return {
    date: `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`,
    time: `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`,
  };
}

function fromDateTimeInZone(dateStr: string, timeStr: string, timeZone: string): string | null {
  if (!dateStr) return null;
  const [y, m, d] = dateStr.split("-").map(Number);
  const [hh, mm] = (timeStr || "09:00").split(":").map(Number);
  if (!y || !m || !d) return null;
  return zonedWallTimeToUtc(
    { year: y, month: m, day: d, hour: Number.isFinite(hh) ? hh : 9, minute: Number.isFinite(mm) ? mm : 0 },
    timeZone
  ).toISOString();
}

export function AdvancedSendingConfig({
  value,
  onChange,
  sequenceSteps,
  hideInitialSend = false,
}: {
  value: CampaignScheduleConfig;
  onChange: (next: CampaignScheduleConfig) => void;
  sequenceSteps?: SequenceStepDto[];
  hideInitialSend?: boolean;
}) {
  const stepMeta = useMemo(
    () => new Map((sequenceSteps ?? []).map((s) => [s.stepIndex, s])),
    [sequenceSteps]
  );

  const initialParts = useMemo(
    () => toDateInputInZone(value.initialSendAt, value.timezone),
    [value.initialSendAt, value.timezone]
  );

  const preview = useMemo(() => buildSchedulePreview(value), [value]);

  const updateStep = (stepIndex: number, patch: Partial<CampaignScheduleStepConfig>) => {
    onChange({
      ...value,
      steps: value.steps.map((s) => (s.stepIndex === stepIndex ? { ...s, ...patch } : s)),
    });
  };

  const toggleDay = (step: CampaignScheduleStepConfig, day: number) => {
    const exists = step.allowedDays.includes(day);
    if (exists && step.allowedDays.length === 1) return; // keep at least 1 day
    const next = exists ? step.allowedDays.filter((d) => d !== day) : [...step.allowedDays, day];
    updateStep(step.stepIndex, { allowedDays: next });
  };

  return (
    <div className="space-y-4 text-xs">
      {/* Timezone & Optional End Date */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label className="mb-1 flex items-center gap-1.5 font-medium text-ink-muted">
            <Globe className="h-3.5 w-3.5 text-ink-faint" />
            Sending timezone
          </label>
          <select
            value={value.timezone}
            onChange={(e) => onChange({ ...value, timezone: e.target.value })}
            className="w-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs text-ink focus:outline-none focus:ring-1 focus:ring-brand"
          >
            {COMMON_TIMEZONES.map((tz) => (
              <option key={tz.value} value={tz.value}>
                {tz.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="mb-1 flex items-center gap-1.5 font-medium text-ink-muted">
            <Calendar className="h-3.5 w-3.5 text-ink-faint" />
            Sequence end date <span className="text-ink-faint font-normal">(optional)</span>
          </label>
          <input
            type="date"
            value={value.endDate ?? ""}
            onChange={(e) => onChange({ ...value, endDate: e.target.value || null })}
            className="w-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs text-ink focus:outline-none focus:ring-1 focus:ring-brand"
          />
        </div>
      </div>

      {/* Initial email send date/time */}
      {!hideInitialSend && (
        <div className="rounded-lg border border-line bg-surface-muted/30 p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-ink">Initial Email (Step 0)</span>
              {value.initialSendAt ? (
                <span className="rounded bg-brand/10 px-1.5 py-0.5 text-[10px] font-medium text-brand">
                  Scheduled
                </span>
              ) : (
                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300">
                  Starts immediately
                </span>
              )}
            </div>
            {value.initialSendAt && (
              <button
                type="button"
                onClick={() => onChange({ ...value, initialSendAt: null })}
                className="text-[11px] font-medium text-brand hover:underline"
              >
                Send immediately instead
              </button>
            )}
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div className="min-w-0">
              <label className="mb-1 block text-[11px] text-ink-subtle">Date (leave blank for immediate)</label>
              <input
                type="date"
                value={initialParts.date}
                onChange={(e) =>
                  onChange({
                    ...value,
                    initialSendAt: fromDateTimeInZone(e.target.value, initialParts.time || "09:00", value.timezone),
                  })
                }
                className="w-full min-w-0 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs text-ink focus:outline-none focus:ring-1 focus:ring-brand"
              />
            </div>
            <div className="min-w-0">
              <label className="mb-1 block text-[11px] text-ink-subtle">
                Time {initialParts.date ? `(${value.timezone})` : "(select a date first)"}
              </label>
              <input
                type="time"
                value={initialParts.date ? initialParts.time || "09:00" : ""}
                disabled={!initialParts.date}
                onChange={(e) =>
                  onChange({
                    ...value,
                    initialSendAt: fromDateTimeInZone(initialParts.date, e.target.value, value.timezone),
                  })
                }
                className="w-full min-w-0 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs text-ink disabled:opacity-50 focus:outline-none focus:ring-1 focus:ring-brand"
              />
            </div>
          </div>
        </div>
      )}

      {/* Per-step Follow-up Schedule */}
      {value.steps.length > 0 && (
        <div className="space-y-2.5">
          <p className="font-semibold text-ink">Follow-up Step Schedules</p>
          {value.steps.map((step) => {
            const meta = stepMeta.get(step.stepIndex);
            const cleanPurpose = meta?.purpose?.replace(/\s*\([^)]*days?\)\s*$/i, "").trim();
            return (
              <div key={step.stepIndex} className="rounded-lg border border-line bg-surface-muted/30 p-3 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-ink">
                    Step {step.stepIndex}{cleanPurpose ? ` · ${cleanPurpose}` : ""}
                  </span>
                  <span className="rounded bg-surface-sunken px-2 py-0.5 text-[10px] font-medium text-ink-subtle">
                    +{step.delayDays} {step.delayBusinessDaysOnly ? "business" : "calendar"} {step.delayDays === 1 ? "day" : "days"}
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="min-w-0">
                    <label className="mb-1 block text-[11px] text-ink-subtle">Delay after previous</label>
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        min={0}
                        max={90}
                        value={step.delayDays}
                        onChange={(e) => updateStep(step.stepIndex, { delayDays: Math.max(0, Number(e.target.value) || 0) })}
                        className="w-16 shrink-0 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs text-ink focus:outline-none focus:ring-1 focus:ring-brand"
                      />
                      <select
                        value={step.delayBusinessDaysOnly ? "business" : "calendar"}
                        onChange={(e) =>
                          updateStep(step.stepIndex, { delayBusinessDaysOnly: e.target.value === "business" })
                        }
                        className="min-w-0 flex-1 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs text-ink focus:outline-none focus:ring-1 focus:ring-brand"
                      >
                        <option value="business">Business days (Mon–Fri)</option>
                        <option value="calendar">Calendar days</option>
                      </select>
                    </div>
                  </div>

                  <div className="min-w-0">
                    <label className="mb-1 flex items-center gap-1 text-[11px] text-ink-subtle">
                      <Clock className="h-3 w-3 shrink-0" />
                      Preferred send time
                    </label>
                    <input
                      type="time"
                      value={step.preferredTime}
                      onChange={(e) => updateStep(step.stepIndex, { preferredTime: e.target.value || "10:00" })}
                      className="w-full min-w-0 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs text-ink focus:outline-none focus:ring-1 focus:ring-brand"
                    />
                  </div>
                </div>

                <div>
                  <label className="mb-1.5 block text-[11px] text-ink-subtle">Allowed sending days</label>
                  <div className="flex flex-wrap gap-1.5">
                    {DAY_LABELS.map(({ day, short }) => {
                      const active = step.allowedDays.includes(day);
                      return (
                        <button
                          key={day}
                          type="button"
                          onClick={() => toggleDay(step, day)}
                          className={`rounded-md px-2.5 py-1 text-[11px] font-medium border transition-colors ${
                            active
                              ? "border-brand bg-brand/10 text-brand"
                              : "border-line bg-surface text-ink-faint hover:text-ink"
                          }`}
                        >
                          {short}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Planned Sending Schedule Summary */}
      <div className="rounded-lg border border-brand/20 bg-brand/5 p-3 space-y-1.5">
        <p className="font-semibold text-ink">Planned Sending Schedule Summary</p>
        <ul className="space-y-1.5 text-[11px] text-ink-muted">
          {preview.map((item) => (
            <li key={item.stepIndex} className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0.5 sm:gap-2">
              <span className="font-medium text-ink">
                {item.stepIndex === 0 ? "Initial Email" : `Follow-up ${item.stepIndex}`}
              </span>
              <span className={item.skippedAfterEndDate ? "text-amber-700 line-through" : "text-ink-muted"}>
                {item.stepIndex === 0 && !value.initialSendAt
                  ? "Starts immediately on confirmation (not scheduled)"
                  : item.formatted}
                {item.skippedAfterEndDate ? " (after end date — skipped)" : ""}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

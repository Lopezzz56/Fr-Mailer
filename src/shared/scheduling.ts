import { z } from "zod";

export const DEFAULT_ORG_TIMEZONE = "Asia/Kolkata";
export const DEFAULT_ALLOWED_DAYS = [1, 2, 3, 4, 5]; // Mon–Fri

export const COMMON_TIMEZONES = [
  { value: "Asia/Kolkata", label: "India Standard Time (Asia/Kolkata)" },
  { value: "UTC", label: "UTC" },
  { value: "America/New_York", label: "US Eastern (America/New_York)" },
  { value: "America/Chicago", label: "US Central (America/Chicago)" },
  { value: "America/Los_Angeles", label: "US Pacific (America/Los_Angeles)" },
  { value: "Europe/London", label: "London (Europe/London)" },
  { value: "Europe/Berlin", label: "Central Europe (Europe/Berlin)" },
  { value: "Asia/Dubai", label: "Dubai (Asia/Dubai)" },
  { value: "Asia/Singapore", label: "Singapore (Asia/Singapore)" },
  { value: "Australia/Sydney", label: "Sydney (Australia/Sydney)" },
] as const;

export const DAY_LABELS = [
  { day: 1, short: "Mon" },
  { day: 2, short: "Tue" },
  { day: 3, short: "Wed" },
  { day: 4, short: "Thu" },
  { day: 5, short: "Fri" },
  { day: 6, short: "Sat" },
  { day: 0, short: "Sun" },
] as const;

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const CampaignScheduleStepConfigSchema = z.object({
  stepIndex: z.number().int().min(1).max(10),
  delayDays: z.number().int().min(0).max(90).default(3),
  delayBusinessDaysOnly: z.boolean().default(true),
  preferredTime: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, "Use HH:mm (24h) format").default("10:00"),
  allowedDays: z.array(z.number().int().min(0).max(6)).min(1, "Select at least one allowed day").default(DEFAULT_ALLOWED_DAYS),
});

export type CampaignScheduleStepConfig = z.infer<typeof CampaignScheduleStepConfigSchema>;

const emptyToNull = (val: unknown) => (val === "" ? null : val);

export const CampaignScheduleConfigSchema = z.object({
  timezone: z.string().min(1).refine(isValidTimeZone, "Invalid IANA timezone").default(DEFAULT_ORG_TIMEZONE),
  initialSendAt: z.preprocess(emptyToNull, z.string().datetime().nullable().optional()),
  endDate: z.preprocess(emptyToNull, z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").nullable().optional()),
  steps: z.array(CampaignScheduleStepConfigSchema).default([]),
});

export type CampaignScheduleConfig = z.infer<typeof CampaignScheduleConfigSchema>;

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  dayOfWeek: number; // 0 = Sun .. 6 = Sat
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function getZonedParts(date: Date, timeZone: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
    hour12: false,
  });
  const parts = fmt.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const rawHour = Number(get("hour"));
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(get("minute")),
    second: Number(get("second")),
    dayOfWeek: WEEKDAY_MAP[get("weekday")] ?? 0,
  };
}

export function formatDateKeyInZone(date: Date, timeZone: string): string {
  const p = getZonedParts(date, timeZone);
  return `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

export function zonedWallTimeToUtc(
  wall: { year: number; month: number; day: number; hour: number; minute: number },
  timeZone: string
): Date {
  const targetAsUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, 0, 0);

  const refine = (utcMs: number) => {
    const actual = getZonedParts(new Date(utcMs), timeZone);
    const actualAsUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, 0, 0);
    return utcMs + (targetAsUtc - actualAsUtc);
  };

  const pass1 = refine(targetAsUtc);
  const pass2 = refine(pass1);
  return new Date(pass2);
}

function nextCalendarDay(dateParts: { year: number; month: number; day: number }): { year: number; month: number; day: number; dayOfWeek: number } {
  const d = new Date(Date.UTC(dateParts.year, dateParts.month - 1, dateParts.day + 1, 12, 0, 0));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    dayOfWeek: d.getUTCDay(),
  };
}

export function parsePreferredTime(preferredTime: string): { hour: number; minute: number } {
  const [hStr, mStr] = preferredTime.split(":");
  const hour = Number(hStr);
  const minute = Number(mStr);
  return {
    hour: Number.isFinite(hour) ? Math.min(23, Math.max(0, hour)) : 10,
    minute: Number.isFinite(minute) ? Math.min(59, Math.max(0, minute)) : 0,
  };
}

export function calculateStepScheduledTime(params: {
  baseDate: Date;
  delayDays: number;
  delayBusinessDaysOnly: boolean;
  preferredTime: string;
  allowedDays: number[];
  timezone: string;
}): Date {
  const { baseDate, delayDays, delayBusinessDaysOnly, preferredTime, allowedDays, timezone } = params;
  const permitted = allowedDays.length > 0 ? allowedDays : DEFAULT_ALLOWED_DAYS;
  const { hour, minute } = parsePreferredTime(preferredTime);
  const baseParts = getZonedParts(baseDate, timezone);

  let cursor = { year: baseParts.year, month: baseParts.month, day: baseParts.day, dayOfWeek: baseParts.dayOfWeek };
  let remaining = Math.max(0, delayDays);

  while (remaining > 0) {
    cursor = nextCalendarDay(cursor);
    if (!delayBusinessDaysOnly || (cursor.dayOfWeek !== 0 && cursor.dayOfWeek !== 6)) {
      remaining--;
    }
  }

  let candidate = zonedWallTimeToUtc({ year: cursor.year, month: cursor.month, day: cursor.day, hour, minute }, timezone);

  for (let guard = 0; guard < 31; guard++) {
    const cParts = getZonedParts(candidate, timezone);
    if (candidate.getTime() >= baseDate.getTime() && permitted.includes(cParts.dayOfWeek)) {
      return candidate;
    }
    cursor = nextCalendarDay(cursor);
    candidate = zonedWallTimeToUtc({ year: cursor.year, month: cursor.month, day: cursor.day, hour, minute }, timezone);
  }

  return candidate;
}

export function isAfterEndDate(date: Date, endDate: string | null | undefined, timezone: string): boolean {
  if (!endDate) return false;
  return formatDateKeyInZone(date, timezone) > endDate;
}

export function isWithinAllowedDays(date: Date, allowedDays: number[], timezone: string): boolean {
  if (!allowedDays.length) return true;
  return allowedDays.includes(getZonedParts(date, timezone).dayOfWeek);
}

export function nextAllowedWindowTime(params: {
  fromDate: Date;
  preferredTime: string;
  allowedDays: number[];
  timezone: string;
}): Date {
  return calculateStepScheduledTime({
    baseDate: params.fromDate,
    delayDays: 0,
    delayBusinessDaysOnly: false,
    preferredTime: params.preferredTime,
    allowedDays: params.allowedDays,
    timezone: params.timezone,
  });
}

export function buildSchedulePreview(
  config: CampaignScheduleConfig,
  referenceNow = new Date()
): Array<{ stepIndex: number; scheduledAt: string; formatted: string; skippedAfterEndDate: boolean }> {
  const initialDate = config.initialSendAt ? new Date(config.initialSendAt) : referenceNow;
  const formatInZone = (d: Date) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: config.timezone,
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(d);

  const result: Array<{ stepIndex: number; scheduledAt: string; formatted: string; skippedAfterEndDate: boolean }> = [
    {
      stepIndex: 0,
      scheduledAt: initialDate.toISOString(),
      formatted: formatInZone(initialDate),
      skippedAfterEndDate: false,
    },
  ];

  let prevDate = initialDate;
  const sortedSteps = [...config.steps].sort((a, b) => a.stepIndex - b.stepIndex);
  for (const step of sortedSteps) {
    const nextDate = calculateStepScheduledTime({
      baseDate: prevDate,
      delayDays: step.delayDays,
      delayBusinessDaysOnly: step.delayBusinessDaysOnly,
      preferredTime: step.preferredTime,
      allowedDays: step.allowedDays,
      timezone: config.timezone,
    });
    const skippedAfterEndDate = isAfterEndDate(nextDate, config.endDate, config.timezone);
    result.push({
      stepIndex: step.stepIndex,
      scheduledAt: nextDate.toISOString(),
      formatted: formatInZone(nextDate),
      skippedAfterEndDate,
    });
    prevDate = nextDate;
  }

  return result;
}

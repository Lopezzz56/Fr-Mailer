-- Additive, rerunnable migration for PR #6 Critical 3:
-- Distinguishes pre-dispatch CLAIMED rows (`dispatchStartedAt IS NULL`) from
-- in-flight SMTP dispatches (`dispatchStartedAt IS NOT NULL`).
ALTER TABLE "sends" ADD COLUMN IF NOT EXISTS "dispatchStartedAt" TIMESTAMPTZ;

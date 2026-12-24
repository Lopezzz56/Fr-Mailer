-- Additive only: immutable approved sequence snapshot & durable follow-up scheduling recovery tracking.
-- Existing historical SENT rows default to followUpRecoveryNeeded = false (never blindly backfilled,
-- never falsely marked as scheduled, and never mutated by automatic recovery).

ALTER TABLE "campaigns" ADD COLUMN "approvedSequenceSnapshot" JSONB;

ALTER TABLE "sends" ADD COLUMN "followUpScheduledAt" TIMESTAMPTZ;

ALTER TABLE "sends" ADD COLUMN "followUpRecoveryNeeded" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "sends_unscheduled_followup_idx" ON "sends"("campaignId", "sentAt")
  WHERE "status" = 'SENT' AND "followUpScheduledAt" IS NULL AND "followUpRecoveryNeeded" = true;

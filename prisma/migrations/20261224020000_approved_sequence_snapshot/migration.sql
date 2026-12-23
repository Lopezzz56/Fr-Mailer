-- Additive only: immutable approved sequence snapshot & durable follow-up scheduling recovery tracking.
-- Existing approved/in-flight campaigns remain NULL (no fabricated historical snapshots).

ALTER TABLE "campaigns" ADD COLUMN "approvedSequenceSnapshot" JSONB;

ALTER TABLE "sends" ADD COLUMN "followUpScheduledAt" TIMESTAMPTZ;

CREATE INDEX "sends_unscheduled_followup_idx" ON "sends"("campaignId", "sentAt")
  WHERE "status" = 'SENT' AND "followUpScheduledAt" IS NULL;

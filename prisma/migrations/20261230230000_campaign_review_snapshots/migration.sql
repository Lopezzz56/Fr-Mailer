-- Phase A: Immutable Campaign Review Snapshots (additive only, rerunnable DDL)
-- Does not modify, rewrite, or delete any existing tables or rows.
-- contactId and templateId are stored as scalar IDs (no FK) so historical snapshots
-- survive Contact or Template deletion unchanged.

-- CreateEnum (rerunnable)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ReviewSnapshotStatus') THEN
    CREATE TYPE "ReviewSnapshotStatus" AS ENUM (
      'BUILDING',
      'FAILED',
      'ACTIVE',
      'SUPERSEDED',
      'APPROVED',
      'REJECTED',
      'WITHDRAWN'
    );
  END IF;
END $$;

-- CreateTable (rerunnable)
CREATE TABLE IF NOT EXISTS "campaign_review_snapshots" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "submissionVersion" INTEGER NOT NULL,
    "snapshotHash" TEXT,
    "configFingerprint" TEXT NOT NULL,
    "status" "ReviewSnapshotStatus" NOT NULL DEFAULT 'BUILDING',
    "submittedById" TEXT,
    "submittedAt" TIMESTAMPTZ,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMPTZ,
    "decisionNote" TEXT,
    "templateConfig" JSONB NOT NULL,
    "summary" JSONB,
    "errorMessage" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "campaign_review_snapshots_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "campaign_review_recipients" (
    "id" TEXT NOT NULL,
    "snapshotId" TEXT NOT NULL,
    "contactId" TEXT,
    "email" CITEXT NOT NULL,
    "firstName" TEXT,
    "lastName" TEXT,
    "company" TEXT,
    "title" TEXT,
    "phone" TEXT,
    "hotelSegment" TEXT,
    "contactPersona" TEXT,
    "personalizationStatus" TEXT NOT NULL,
    "effectiveGreeting" TEXT NOT NULL,
    "referencedCustomFields" JSONB NOT NULL DEFAULT '{}',
    "recipientDigest" TEXT NOT NULL,

    CONSTRAINT "campaign_review_recipients_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "campaign_review_recipients"
  ADD COLUMN IF NOT EXISTS "phone" TEXT,
  ADD COLUMN IF NOT EXISTS "hotelSegment" TEXT,
  ADD COLUMN IF NOT EXISTS "contactPersona" TEXT;

CREATE TABLE IF NOT EXISTS "campaign_review_recipient_steps" (
    "id" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "stepIndex" INTEGER NOT NULL,
    "templateId" TEXT NOT NULL,
    "templateName" TEXT NOT NULL,
    "templateVersion" INTEGER NOT NULL,
    "assignmentSource" TEXT NOT NULL,
    "personalizationStatus" TEXT NOT NULL,
    "missingFields" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "fallbackFields" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "unresolvedPlaceholders" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "stepDigest" TEXT NOT NULL,

    CONSTRAINT "campaign_review_recipient_steps_pkey" PRIMARY KEY ("id")
);

-- CreateIndex (rerunnable)
CREATE UNIQUE INDEX IF NOT EXISTS "campaign_review_snapshots_campaignId_submissionVersion_key"
  ON "campaign_review_snapshots"("campaignId", "submissionVersion");

CREATE INDEX IF NOT EXISTS "campaign_review_snapshots_campaignId_status_idx"
  ON "campaign_review_snapshots"("campaignId", "status");

CREATE INDEX IF NOT EXISTS "campaign_review_snapshots_status_updatedAt_idx"
  ON "campaign_review_snapshots"("status", "updatedAt");

CREATE UNIQUE INDEX IF NOT EXISTS "campaign_review_snapshots_one_active_per_campaign_key"
  ON "campaign_review_snapshots"("campaignId")
  WHERE "status" = 'ACTIVE';

CREATE UNIQUE INDEX IF NOT EXISTS "campaign_review_recipients_snapshotId_email_key"
  ON "campaign_review_recipients"("snapshotId", "email");

CREATE INDEX IF NOT EXISTS "crr_snapshot_status_email_id_idx"
  ON "campaign_review_recipients"("snapshotId", "personalizationStatus", "email", "id");

CREATE INDEX IF NOT EXISTS "campaign_review_recipients_snapshotId_email_id_idx"
  ON "campaign_review_recipients"("snapshotId", "email", "id");

CREATE UNIQUE INDEX IF NOT EXISTS "campaign_review_recipient_steps_recipientId_stepIndex_key"
  ON "campaign_review_recipient_steps"("recipientId", "stepIndex");

CREATE INDEX IF NOT EXISTS "campaign_review_recipient_steps_recipientId_idx"
  ON "campaign_review_recipient_steps"("recipientId");

CREATE INDEX IF NOT EXISTS "campaign_review_recipient_steps_templateId_stepIndex_idx"
  ON "campaign_review_recipient_steps"("templateId", "stepIndex");

-- AddForeignKey (rerunnable)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaign_review_snapshots_campaignId_fkey') THEN
    ALTER TABLE "campaign_review_snapshots"
      ADD CONSTRAINT "campaign_review_snapshots_campaignId_fkey"
      FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaign_review_snapshots_submittedById_fkey') THEN
    ALTER TABLE "campaign_review_snapshots"
      ADD CONSTRAINT "campaign_review_snapshots_submittedById_fkey"
      FOREIGN KEY ("submittedById") REFERENCES "users"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaign_review_snapshots_decidedById_fkey') THEN
    ALTER TABLE "campaign_review_snapshots"
      ADD CONSTRAINT "campaign_review_snapshots_decidedById_fkey"
      FOREIGN KEY ("decidedById") REFERENCES "users"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaign_review_recipients_snapshotId_fkey') THEN
    ALTER TABLE "campaign_review_recipients"
      ADD CONSTRAINT "campaign_review_recipients_snapshotId_fkey"
      FOREIGN KEY ("snapshotId") REFERENCES "campaign_review_snapshots"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaign_review_recipient_steps_recipientId_fkey') THEN
    ALTER TABLE "campaign_review_recipient_steps"
      ADD CONSTRAINT "campaign_review_recipient_steps_recipientId_fkey"
      FOREIGN KEY ("recipientId") REFERENCES "campaign_review_recipients"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

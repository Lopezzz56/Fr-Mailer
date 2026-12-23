-- Stage 1: Smart Recipient Screening and Meeting Protection (additive only)

-- CreateEnum
CREATE TYPE "ScreeningSeverity" AS ENUM ('HARD_BLOCK', 'BLOCK', 'WARN', 'CLEAR');

-- CreateEnum
CREATE TYPE "ScreeningDecision" AS ENUM ('INCLUDE', 'EXCLUDE', 'ACKNOWLEDGE', 'OVERRIDE');

-- CreateEnum
CREATE TYPE "MeetingStatus" AS ENUM ('BOOKED', 'HELD', 'CANCELLED');

-- AlterTable
ALTER TABLE "campaigns" ADD COLUMN "recipientDigests" JSONB;

-- AlterTable
ALTER TABLE "conversations" ADD COLUMN "meetingStatus" "MeetingStatus";

-- CreateTable
CREATE TABLE "campaign_recipient_screenings" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "contactId" TEXT,
    "email" CITEXT NOT NULL,
    "severity" "ScreeningSeverity" NOT NULL,
    "category" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "evidenceHash" TEXT NOT NULL,
    "evidence" JSONB NOT NULL DEFAULT '{}',
    "campaignPurpose" "CampaignOutreachType" NOT NULL,
    "decision" "ScreeningDecision",
    "decisionReason" TEXT,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMPTZ,
    "decidedEvidenceHash" TEXT,
    "decidedPurpose" "CampaignOutreachType",
    "stale" BOOLEAN NOT NULL DEFAULT false,
    "screenedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "campaign_recipient_screenings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "campaign_recipient_screenings_campaignId_email_key" ON "campaign_recipient_screenings"("campaignId", "email");

-- CreateIndex
CREATE INDEX "campaign_recipient_screenings_campaignId_severity_idx" ON "campaign_recipient_screenings"("campaignId", "severity");

-- CreateIndex
CREATE INDEX "campaign_recipient_screenings_email_idx" ON "campaign_recipient_screenings"("email");

-- AddForeignKey
ALTER TABLE "campaign_recipient_screenings" ADD CONSTRAINT "campaign_recipient_screenings_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_recipient_screenings" ADD CONSTRAINT "campaign_recipient_screenings_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_recipient_screenings" ADD CONSTRAINT "campaign_recipient_screenings_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

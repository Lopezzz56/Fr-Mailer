DO $$ BEGIN
  CREATE TYPE "OutreachIdentityType" AS ENUM ('PERSONAL', 'SHARED_EMPLOYEE', 'OFFICIAL_ROLE');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "OutreachIdentityStatus" AS ENUM ('PENDING', 'APPROVED', 'REVOKED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "mailbox_accounts"
  ADD COLUMN IF NOT EXISTS "isActive" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "mailbox_access"
  ADD COLUMN IF NOT EXISTS "status" "OutreachIdentityStatus" NOT NULL DEFAULT 'APPROVED',
  ADD COLUMN IF NOT EXISTS "approvedById" TEXT,
  ADD COLUMN IF NOT EXISTS "approvedAt" TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS "revokedById" TEXT,
  ADD COLUMN IF NOT EXISTS "revokedAt" TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS "outreach_identities" (
  "id" TEXT NOT NULL,
  "mailboxId" TEXT NOT NULL,
  "userId" TEXT,
  "identityType" "OutreachIdentityType" NOT NULL DEFAULT 'SHARED_EMPLOYEE',
  "fromName" TEXT NOT NULL,
  "status" "OutreachIdentityStatus" NOT NULL DEFAULT 'PENDING',
  "version" INTEGER NOT NULL DEFAULT 1,
  "approvedById" TEXT,
  "approvedAt" TIMESTAMPTZ,
  "revokedById" TEXT,
  "revokedAt" TIMESTAMPTZ,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outreach_identities_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "outreach_identities_mailboxId_fkey" FOREIGN KEY ("mailboxId") REFERENCES "mailbox_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "outreach_identities_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "outreach_identities_mailboxId_status_idx" ON "outreach_identities"("mailboxId", "status");
CREATE INDEX IF NOT EXISTS "outreach_identities_userId_status_idx" ON "outreach_identities"("userId", "status");

ALTER TABLE "campaigns"
  ADD COLUMN IF NOT EXISTS "replyToApprovedById" TEXT,
  ADD COLUMN IF NOT EXISTS "replyToApprovedAt" TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS "outreachIdentityId" TEXT;

DO $$ BEGIN
  ALTER TABLE "campaigns"
    ADD CONSTRAINT "campaigns_outreachIdentityId_fkey"
    FOREIGN KEY ("outreachIdentityId") REFERENCES "outreach_identities"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "sends"
  ADD COLUMN IF NOT EXISTS "fromNameSnapshot" TEXT,
  ADD COLUMN IF NOT EXISTS "fromEmailSnapshot" TEXT,
  ADD COLUMN IF NOT EXISTS "replyToSnapshot" TEXT,
  ADD COLUMN IF NOT EXISTS "outreachIdentityId" TEXT,
  ADD COLUMN IF NOT EXISTS "identityVersion" INTEGER,
  ADD COLUMN IF NOT EXISTS "identityApprovedById" TEXT;

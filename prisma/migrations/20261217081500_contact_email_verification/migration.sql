DO $$ BEGIN
  CREATE TYPE "EmailVerificationStatus" AS ENUM ('VALID', 'INVALID', 'RISKY', 'UNKNOWN');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "contacts"
  ADD COLUMN IF NOT EXISTS "emailVerificationStatus" "EmailVerificationStatus",
  ADD COLUMN IF NOT EXISTS "emailVerificationReason" TEXT,
  ADD COLUMN IF NOT EXISTS "emailVerifiedAt" TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS "contacts_emailVerificationStatus_idx" ON "contacts"("emailVerificationStatus");

-- PR #5 Phase 1: Person Identity Foundation (additive only + rerunnable DDL + idempotent 1:1 backfill)
-- Never merges existing Contact records and never infers identity by name/company/title.
-- Note: Contact remains the canonical source for existing profile fields
-- (firstName, lastName, company, title, phone, email) until intentional consolidation.

-- CreateEnum (rerunnable)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'PersonEmailType') THEN
    CREATE TYPE "PersonEmailType" AS ENUM ('WORK', 'PERSONAL', 'ROLE', 'OTHER');
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'PersonEmailStatus') THEN
    CREATE TYPE "PersonEmailStatus" AS ENUM ('ACTIVE', 'BOUNCED', 'INVALID', 'UNVERIFIED');
  END IF;
END $$;

-- CreateTable (rerunnable)
CREATE TABLE IF NOT EXISTS "persons" (
    "id" TEXT NOT NULL,
    "displayName" TEXT,
    "firstName" TEXT,
    "lastName" TEXT,
    "company" TEXT,
    "title" TEXT,
    "phone" TEXT,
    "notes" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "persons_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "person_email_addresses" (
    "id" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "email" CITEXT NOT NULL,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "type" "PersonEmailType" NOT NULL DEFAULT 'WORK',
    "status" "PersonEmailStatus" NOT NULL DEFAULT 'UNVERIFIED',
    "verifiedAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "person_email_addresses_pkey" PRIMARY KEY ("id")
);

-- AlterTable (rerunnable)
ALTER TABLE "contacts" ADD COLUMN IF NOT EXISTS "personId" TEXT;

-- CreateIndex (rerunnable)
CREATE INDEX IF NOT EXISTS "persons_company_idx" ON "persons"("company");

CREATE INDEX IF NOT EXISTS "persons_createdById_idx" ON "persons"("createdById");

CREATE UNIQUE INDEX IF NOT EXISTS "person_email_addresses_email_key" ON "person_email_addresses"("email");

CREATE INDEX IF NOT EXISTS "person_email_addresses_personId_idx" ON "person_email_addresses"("personId");

CREATE INDEX IF NOT EXISTS "person_email_addresses_personId_isPrimary_idx" ON "person_email_addresses"("personId", "isPrimary");

-- Enforce at most ONE primary email address per person at the database level
CREATE UNIQUE INDEX IF NOT EXISTS "person_email_addresses_one_primary_per_person_idx"
  ON "person_email_addresses"("personId")
  WHERE "isPrimary" = true;

CREATE INDEX IF NOT EXISTS "contacts_personId_idx" ON "contacts"("personId");

-- AddForeignKey (rerunnable)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'persons_createdById_fkey'
  ) THEN
    ALTER TABLE "persons"
      ADD CONSTRAINT "persons_createdById_fkey"
      FOREIGN KEY ("createdById") REFERENCES "users"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'person_email_addresses_personId_fkey'
  ) THEN
    ALTER TABLE "person_email_addresses"
      ADD CONSTRAINT "person_email_addresses_personId_fkey"
      FOREIGN KEY ("personId") REFERENCES "persons"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'contacts_personId_fkey'
  ) THEN
    ALTER TABLE "contacts"
      ADD CONSTRAINT "contacts_personId_fkey"
      FOREIGN KEY ("personId") REFERENCES "persons"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- Deterministic, idempotent 1:1 historical backfill for all existing Contacts
-- 1. Create one Person per existing Contact
INSERT INTO "persons" ("id", "displayName", "firstName", "lastName", "company", "title", "phone", "createdById", "createdAt", "updatedAt")
SELECT
  'prn_' || c."id",
  NULLIF(TRIM(COALESCE(c."firstName", '') || ' ' || COALESCE(c."lastName", '')), ''),
  c."firstName",
  c."lastName",
  c."company",
  c."title",
  c."phone",
  c."createdById",
  c."importedAt",
  NOW()
FROM "contacts" c
WHERE c."personId" IS NULL
ON CONFLICT ("id") DO NOTHING;

-- 2. Create one primary PersonEmailAddress per existing Contact
INSERT INTO "person_email_addresses" ("id", "personId", "email", "isPrimary", "type", "status", "verifiedAt", "createdAt", "updatedAt")
SELECT
  'pea_' || c."id",
  'prn_' || c."id",
  c."email",
  true,
  'WORK'::"PersonEmailType",
  CASE
    WHEN c."emailVerificationStatus" = 'INVALID' THEN 'INVALID'::"PersonEmailStatus"
    WHEN c."emailVerificationStatus" = 'VALID' THEN 'ACTIVE'::"PersonEmailStatus"
    ELSE 'UNVERIFIED'::"PersonEmailStatus"
  END,
  c."emailVerifiedAt",
  c."importedAt",
  NOW()
FROM "contacts" c
WHERE c."personId" IS NULL
ON CONFLICT ("email") DO NOTHING;

-- 3. Link Contact.personId -> Person ONLY when both the Person and its matching
--    PersonEmailAddress exist for that exact (personId, email) pair.
UPDATE "contacts" c
SET "personId" = 'prn_' || c."id"
WHERE c."personId" IS NULL
  AND EXISTS (
    SELECT 1
    FROM "persons" p
    WHERE p."id" = 'prn_' || c."id"
  )
  AND EXISTS (
    SELECT 1
    FROM "person_email_addresses" pea
    WHERE pea."personId" = 'prn_' || c."id"
      AND pea."email" = c."email"
  );

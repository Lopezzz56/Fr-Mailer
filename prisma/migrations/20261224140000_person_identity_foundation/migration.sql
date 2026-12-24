-- PR #5 Phase 1: Person Identity Foundation (additive only + idempotent 1:1 backfill)
-- Never merges existing Contact records and never infers identity by name/company/title.

-- CreateEnum
CREATE TYPE "PersonEmailType" AS ENUM ('WORK', 'PERSONAL', 'ROLE', 'OTHER');

-- CreateEnum
CREATE TYPE "PersonEmailStatus" AS ENUM ('ACTIVE', 'BOUNCED', 'INVALID', 'UNVERIFIED');

-- CreateTable
CREATE TABLE "persons" (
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

-- CreateTable
CREATE TABLE "person_email_addresses" (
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

-- AlterTable
ALTER TABLE "contacts" ADD COLUMN "personId" TEXT;

-- CreateIndex
CREATE INDEX "persons_company_idx" ON "persons"("company");

-- CreateIndex
CREATE INDEX "persons_createdById_idx" ON "persons"("createdById");

-- CreateIndex
CREATE UNIQUE INDEX "person_email_addresses_email_key" ON "person_email_addresses"("email");

-- CreateIndex
CREATE INDEX "person_email_addresses_personId_idx" ON "person_email_addresses"("personId");

-- CreateIndex
CREATE INDEX "person_email_addresses_personId_isPrimary_idx" ON "person_email_addresses"("personId", "isPrimary");

-- Enforce at most ONE primary email address per person at the database level
CREATE UNIQUE INDEX "person_email_addresses_one_primary_per_person_idx"
  ON "person_email_addresses"("personId")
  WHERE "isPrimary" = true;

-- CreateIndex
CREATE INDEX "contacts_personId_idx" ON "contacts"("personId");

-- AddForeignKey
ALTER TABLE "person_email_addresses"
  ADD CONSTRAINT "person_email_addresses_personId_fkey"
  FOREIGN KEY ("personId") REFERENCES "persons"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contacts"
  ADD CONSTRAINT "contacts_personId_fkey"
  FOREIGN KEY ("personId") REFERENCES "persons"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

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

-- 3. Link Contact.personId -> new Person
UPDATE "contacts" c
SET "personId" = 'prn_' || c."id"
WHERE c."personId" IS NULL;

-- Required PostgreSQL extensions for Mailer
CREATE EXTENSION IF NOT EXISTS citext;

-- CreateEnum
CREATE TYPE "CampaignStatus" AS ENUM ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SENDING', 'PAUSED', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CampaignOutreachType" AS ENUM ('CUSTOMER_OUTREACH', 'PARTNERSHIPS', 'ADVISORS', 'HIRING_TALENT', 'PRESS_MEDIA', 'OTHER');

-- CreateEnum
CREATE TYPE "CampaignAutomationMode" AS ENUM ('MANUAL', 'APPROVAL_REQUIRED', 'AUTOMATIC');

-- CreateEnum
CREATE TYPE "RecipientSequenceState" AS ENUM ('PENDING_INITIAL', 'INITIAL_SENT', 'FOLLOW_UP_SCHEDULED', 'AWAITING_APPROVAL', 'FOLLOW_UP_SENT', 'REPLY_RECEIVED', 'BOUNCED', 'SUPPRESSED', 'PAUSED', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ConversationStatus" AS ENUM ('NEEDS_REPLY', 'WAITING_FOR_CONTACT', 'MEETING_COORDINATION', 'MEETING_SCHEDULED', 'INTERESTED', 'NOT_INTERESTED', 'CLOSED');

-- CreateEnum
CREATE TYPE "MessageDirection" AS ENUM ('INBOUND', 'OUTBOUND');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('PENDING', 'CLAIMED', 'SENT', 'FAILED', 'UNKNOWN', 'SKIPPED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "SendEventType" AS ENUM ('HARD_BOUNCE', 'SOFT_BOUNCE', 'REPLY', 'UNSUBSCRIBE');

-- CreateEnum
CREATE TYPE "SuppressionReason" AS ENUM ('HARD_BOUNCE', 'SOFT_BOUNCE', 'SPAM_COMPLAINT', 'UNSUBSCRIBE', 'MANUAL', 'INVALID_EMAIL', 'DOMAIN_SUPPRESSION');

-- CreateEnum
CREATE TYPE "OutreachIdentityType" AS ENUM ('PERSONAL', 'SHARED_EMPLOYEE', 'OFFICIAL_ROLE');

-- CreateEnum
CREATE TYPE "OutreachIdentityStatus" AS ENUM ('PENDING', 'APPROVED', 'REVOKED');

-- CreateEnum
CREATE TYPE "EmailVerificationStatus" AS ENUM ('VALID', 'INVALID', 'RISKY', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "EnrichmentStatus" AS ENUM ('GUESSED', 'VERIFIED', 'MANUAL', 'REJECTED');

-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('FOUNDER', 'FOUNDER_OFFICE', 'EMPLOYEE');

-- CreateEnum
CREATE TYPE "CampaignAccessRole" AS ENUM ('OWNER', 'EDITOR', 'VIEWER');

-- CreateEnum
CREATE TYPE "TemplateScope" AS ENUM ('ORGANIZATION', 'PERSONAL', 'SHARED', 'CAMPAIGN');

-- CreateEnum
CREATE TYPE "UserStatus" AS ENUM ('INVITED', 'ACTIVE', 'DISABLED');

-- CreateEnum
CREATE TYPE "AuthTokenPurpose" AS ENUM ('INVITE', 'PASSWORD_RESET');

-- CreateTable
CREATE TABLE "contacts" (
    "id" TEXT NOT NULL,
    "email" CITEXT NOT NULL,
    "firstName" TEXT,
    "lastName" TEXT,
    "company" TEXT,
    "title" TEXT,
    "phone" TEXT,
    "customFields" JSONB NOT NULL DEFAULT '{}',
    "source" TEXT,
    "importedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "hotelSegment" TEXT,
    "hotelSegmentConfidence" DOUBLE PRECISION,
    "hotelSegmentStatus" "EnrichmentStatus",
    "contactPersona" TEXT,
    "contactPersonaConfidence" DOUBLE PRECISION,
    "contactPersonaStatus" "EnrichmentStatus",
    "emailVerificationStatus" "EmailVerificationStatus",
    "emailVerificationReason" TEXT,
    "emailVerifiedAt" TIMESTAMPTZ,
    "createdById" TEXT,

    CONSTRAINT "contacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contact_lists" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "createdById" TEXT,
    "isShared" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "contact_lists_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_members" (
    "id" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "contactListId" TEXT NOT NULL,
    "addedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "campaign_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "import_batches" (
    "id" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "contactListId" TEXT,
    "createdById" TEXT,
    "duplicatePolicy" TEXT NOT NULL,
    "totalRows" INTEGER NOT NULL,
    "created" INTEGER NOT NULL,
    "updated" INTEGER NOT NULL,
    "unchanged" INTEGER NOT NULL,
    "skipped" INTEGER NOT NULL,
    "errors" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "templates" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "bodyHtml" TEXT NOT NULL,
    "bodyText" TEXT,
    "attachments" JSONB NOT NULL DEFAULT '[]',
    "description" TEXT,
    "category" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "scope" "TemplateScope" NOT NULL DEFAULT 'ORGANIZATION',
    "createdById" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaigns" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "status" "CampaignStatus" NOT NULL DEFAULT 'DRAFT',
    "templateId" TEXT NOT NULL,
    "contactListId" TEXT NOT NULL,
    "fromName" TEXT NOT NULL,
    "fromEmail" TEXT,
    "replyTo" TEXT,
    "replyToApprovedById" TEXT,
    "replyToApprovedAt" TIMESTAMPTZ,
    "mailboxId" TEXT,
    "outreachIdentityId" TEXT,
    "sendRatePerMinute" INTEGER NOT NULL DEFAULT 20,
    "automationMode" "CampaignAutomationMode" NOT NULL DEFAULT 'APPROVAL_REQUIRED',
    "outreachType" "CampaignOutreachType" NOT NULL DEFAULT 'CUSTOMER_OUTREACH',
    "scheduleConfig" JSONB,
    "subject" TEXT,
    "bodyHtml" TEXT,
    "bodyText" TEXT,
    "contentHash" TEXT,
    "createdById" TEXT,
    "approvalRequestedById" TEXT,
    "approvalRequestedAt" TIMESTAMPTZ,
    "approvedById" TEXT,
    "approvedAt" TIMESTAMPTZ,
    "approvalRole" "UserRole",
    "pausedReason" TEXT,
    "startedAt" TIMESTAMPTZ,
    "completedAt" TIMESTAMPTZ,
    "cancelledAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_collaborators" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "CampaignAccessRole" NOT NULL DEFAULT 'EDITOR',
    "addedById" TEXT,
    "addedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "campaign_collaborators_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sends" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "contactId" TEXT,
    "email" CITEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "html" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "attachments" JSONB NOT NULL DEFAULT '[]',
    "status" "DeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "skipReason" TEXT,
    "messageId" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "claimedAt" TIMESTAMPTZ,
    "sentAt" TIMESTAMPTZ,
    "bouncedAt" TIMESTAMPTZ,
    "repliedAt" TIMESTAMPTZ,
    "unsubscribedAt" TIMESTAMPTZ,
    "templateId" TEXT,
    "templateVersion" INTEGER,
    "assignmentReason" TEXT,
    "stepIndex" INTEGER NOT NULL DEFAULT 0,
    "scheduledFor" TIMESTAMPTZ,
    "approvedAt" TIMESTAMPTZ,
    "inReplyToId" TEXT,
    "isCustom" BOOLEAN NOT NULL DEFAULT false,
    "mailboxId" TEXT,
    "sentByUserId" TEXT,
    "fromNameSnapshot" TEXT,
    "fromEmailSnapshot" TEXT,
    "replyToSnapshot" TEXT,
    "outreachIdentityId" TEXT,
    "identityVersion" INTEGER,
    "identityApprovedById" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "sends_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "send_events" (
    "id" TEXT NOT NULL,
    "sendId" TEXT NOT NULL,
    "type" "SendEventType" NOT NULL,
    "occurredAt" TIMESTAMPTZ NOT NULL,
    "detail" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "send_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_templates" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "templateId" TEXT NOT NULL,
    "isFallback" BOOLEAN NOT NULL DEFAULT false,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "campaign_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_rules" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "templateId" TEXT NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "hotelSegment" TEXT,
    "contactPersona" TEXT,
    "requiresVerified" BOOLEAN NOT NULL DEFAULT false,
    "minConfidence" DOUBLE PRECISION,
    "city" TEXT,
    "description" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "campaign_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_recipient_overrides" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "templateId" TEXT NOT NULL,
    "reason" TEXT,
    "customSubject" TEXT,
    "customBodyHtml" TEXT,
    "customBodyText" TEXT,
    "isCustom" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "campaign_recipient_overrides_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_sequence_steps" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "stepIndex" INTEGER NOT NULL,
    "purpose" TEXT NOT NULL,
    "delayDays" INTEGER NOT NULL DEFAULT 3,
    "delayBusinessDaysOnly" BOOLEAN NOT NULL DEFAULT true,
    "subjectMode" TEXT NOT NULL DEFAULT 'THREADED',
    "customSubject" TEXT,
    "templateId" TEXT NOT NULL,
    "promptInstructions" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "campaign_sequence_steps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_recipient_states" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "contactId" TEXT,
    "email" CITEXT NOT NULL,
    "state" "RecipientSequenceState" NOT NULL DEFAULT 'PENDING_INITIAL',
    "currentStepIndex" INTEGER NOT NULL DEFAULT 0,
    "nextActionAt" TIMESTAMPTZ,
    "nextStepIndex" INTEGER,
    "pausedReason" TEXT,
    "cancelledReason" TEXT,
    "lastSentAt" TIMESTAMPTZ,
    "lastMessageId" TEXT,
    "repliedAt" TIMESTAMPTZ,
    "bouncedAt" TIMESTAMPTZ,
    "unsubscribedAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "campaign_recipient_states_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "suppression_entries" (
    "id" TEXT NOT NULL,
    "email" CITEXT NOT NULL,
    "reason" "SuppressionReason" NOT NULL,
    "source" TEXT NOT NULL,
    "campaignId" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ,

    CONSTRAINT "suppression_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "enrichments" (
    "id" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "field" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL DEFAULT 0.5,
    "status" "EnrichmentStatus" NOT NULL DEFAULT 'GUESSED',
    "evidence" JSONB NOT NULL DEFAULT '{}',
    "createdById" TEXT,
    "verifiedAt" TIMESTAMPTZ,
    "verifiedBy" TEXT,
    "appliedAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "enrichments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL,
    "email" CITEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" "UserRole" NOT NULL DEFAULT 'EMPLOYEE',
    "status" "UserStatus" NOT NULL DEFAULT 'INVITED',
    "passwordHash" TEXT,
    "invitedById" TEXT,
    "lastLoginAt" TIMESTAMPTZ,
    "senderName" TEXT,
    "sendingEmail" TEXT,
    "canSendWithoutApproval" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mailbox_accounts" (
    "id" TEXT NOT NULL,
    "email" CITEXT NOT NULL,
    "fromName" TEXT NOT NULL,
    "encryptedPassword" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "lastVerifiedAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "mailbox_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mailbox_access" (
    "id" TEXT NOT NULL,
    "mailboxId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "senderName" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "status" "OutreachIdentityStatus" NOT NULL DEFAULT 'APPROVED',
    "approvedById" TEXT,
    "approvedAt" TIMESTAMPTZ,
    "revokedById" TEXT,
    "revokedAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "mailbox_access_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outreach_identities" (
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
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "outreach_identities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_mailboxes" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "email" CITEXT NOT NULL,
    "fromName" TEXT NOT NULL,
    "encryptedPassword" TEXT NOT NULL,
    "lastVerifiedAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "user_mailboxes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sessions" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ NOT NULL,
    "lastSeenAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ipAddress" TEXT,
    "userAgent" TEXT,

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth_tokens" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "purpose" "AuthTokenPurpose" NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ NOT NULL,
    "usedAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "auth_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "entityId" TEXT,
    "entityType" TEXT,
    "userId" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "settings" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversations" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "contactId" TEXT,
    "recipientEmail" CITEXT NOT NULL,
    "ownerId" TEXT,
    "initialSendId" TEXT,
    "status" "ConversationStatus" NOT NULL DEFAULT 'NEEDS_REPLY',
    "subject" TEXT NOT NULL,
    "sentiment" TEXT,
    "snippet" TEXT,
    "nextAction" TEXT,
    "nextActionDueAt" TIMESTAMPTZ,
    "meetingAt" TIMESTAMPTZ,
    "meetingNotes" TEXT,
    "outcome" TEXT,
    "lastMessageAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversation_messages" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "direction" "MessageDirection" NOT NULL,
    "senderEmail" TEXT NOT NULL,
    "senderName" TEXT,
    "recipientEmail" TEXT NOT NULL,
    "recipientName" TEXT,
    "subject" TEXT NOT NULL,
    "bodyText" TEXT NOT NULL DEFAULT '',
    "bodyHtml" TEXT,
    "snippet" TEXT,
    "messageId" TEXT,
    "inReplyTo" TEXT,
    "references" TEXT,
    "sentAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sendId" TEXT,
    "attachments" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "conversation_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "contacts_email_key" ON "contacts"("email");

-- CreateIndex
CREATE INDEX "contacts_company_idx" ON "contacts"("company");

-- CreateIndex
CREATE INDEX "contacts_hotelSegment_idx" ON "contacts"("hotelSegment");

-- CreateIndex
CREATE INDEX "contacts_contactPersona_idx" ON "contacts"("contactPersona");

-- CreateIndex
CREATE INDEX "contacts_createdById_idx" ON "contacts"("createdById");

-- CreateIndex
CREATE INDEX "contacts_emailVerificationStatus_idx" ON "contacts"("emailVerificationStatus");

-- CreateIndex
CREATE UNIQUE INDEX "contact_lists_name_key" ON "contact_lists"("name");

-- CreateIndex
CREATE INDEX "contact_lists_createdById_idx" ON "contact_lists"("createdById");

-- CreateIndex
CREATE INDEX "campaign_members_contactListId_idx" ON "campaign_members"("contactListId");

-- CreateIndex
CREATE UNIQUE INDEX "campaign_members_contactId_contactListId_key" ON "campaign_members"("contactId", "contactListId");

-- CreateIndex
CREATE INDEX "import_batches_createdAt_idx" ON "import_batches"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "templates_name_key" ON "templates"("name");

-- CreateIndex
CREATE INDEX "templates_scope_idx" ON "templates"("scope");

-- CreateIndex
CREATE INDEX "templates_createdById_idx" ON "templates"("createdById");

-- CreateIndex
CREATE INDEX "templates_category_idx" ON "templates"("category");

-- CreateIndex
CREATE UNIQUE INDEX "campaigns_name_key" ON "campaigns"("name");

-- CreateIndex
CREATE INDEX "campaigns_status_idx" ON "campaigns"("status");

-- CreateIndex
CREATE INDEX "campaigns_contactListId_idx" ON "campaigns"("contactListId");

-- CreateIndex
CREATE INDEX "campaigns_createdById_idx" ON "campaigns"("createdById");

-- CreateIndex
CREATE INDEX "campaigns_mailboxId_idx" ON "campaigns"("mailboxId");

-- CreateIndex
CREATE INDEX "campaigns_outreachType_idx" ON "campaigns"("outreachType");

-- CreateIndex
CREATE INDEX "campaign_collaborators_userId_idx" ON "campaign_collaborators"("userId");

-- CreateIndex
CREATE INDEX "campaign_collaborators_campaignId_idx" ON "campaign_collaborators"("campaignId");

-- CreateIndex
CREATE UNIQUE INDEX "campaign_collaborators_campaignId_userId_key" ON "campaign_collaborators"("campaignId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "sends_messageId_key" ON "sends"("messageId");

-- CreateIndex
CREATE INDEX "sends_campaignId_status_idx" ON "sends"("campaignId", "status");

-- CreateIndex
CREATE INDEX "sends_campaignId_stepIndex_status_idx" ON "sends"("campaignId", "stepIndex", "status");

-- CreateIndex
CREATE INDEX "sends_status_scheduledFor_idx" ON "sends"("status", "scheduledFor");

-- CreateIndex
CREATE INDEX "sends_status_sentAt_idx" ON "sends"("status", "sentAt");

-- CreateIndex
CREATE INDEX "sends_mailboxId_idx" ON "sends"("mailboxId");

-- CreateIndex
CREATE INDEX "sends_sentByUserId_idx" ON "sends"("sentByUserId");

-- CreateIndex
CREATE INDEX "sends_contactId_idx" ON "sends"("contactId");

-- CreateIndex
CREATE UNIQUE INDEX "sends_campaignId_email_stepIndex_key" ON "sends"("campaignId", "email", "stepIndex");

-- CreateIndex
CREATE INDEX "send_events_sendId_idx" ON "send_events"("sendId");

-- CreateIndex
CREATE INDEX "campaign_templates_campaignId_idx" ON "campaign_templates"("campaignId");

-- CreateIndex
CREATE UNIQUE INDEX "campaign_templates_campaignId_templateId_key" ON "campaign_templates"("campaignId", "templateId");

-- CreateIndex
CREATE INDEX "campaign_rules_campaignId_priority_idx" ON "campaign_rules"("campaignId", "priority");

-- CreateIndex
CREATE INDEX "campaign_recipient_overrides_campaignId_idx" ON "campaign_recipient_overrides"("campaignId");

-- CreateIndex
CREATE UNIQUE INDEX "campaign_recipient_overrides_campaignId_contactId_key" ON "campaign_recipient_overrides"("campaignId", "contactId");

-- CreateIndex
CREATE INDEX "campaign_sequence_steps_campaignId_idx" ON "campaign_sequence_steps"("campaignId");

-- CreateIndex
CREATE UNIQUE INDEX "campaign_sequence_steps_campaignId_stepIndex_key" ON "campaign_sequence_steps"("campaignId", "stepIndex");

-- CreateIndex
CREATE INDEX "campaign_recipient_states_campaignId_state_idx" ON "campaign_recipient_states"("campaignId", "state");

-- CreateIndex
CREATE INDEX "campaign_recipient_states_nextActionAt_idx" ON "campaign_recipient_states"("nextActionAt");

-- CreateIndex
CREATE UNIQUE INDEX "campaign_recipient_states_campaignId_email_key" ON "campaign_recipient_states"("campaignId", "email");

-- CreateIndex
CREATE UNIQUE INDEX "suppression_entries_email_key" ON "suppression_entries"("email");

-- CreateIndex
CREATE INDEX "suppression_entries_reason_idx" ON "suppression_entries"("reason");

-- CreateIndex
CREATE INDEX "enrichments_contactId_field_idx" ON "enrichments"("contactId", "field");

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE INDEX "users_role_status_idx" ON "users"("role", "status");

-- CreateIndex
CREATE UNIQUE INDEX "mailbox_accounts_email_key" ON "mailbox_accounts"("email");

-- CreateIndex
CREATE INDEX "mailbox_access_userId_idx" ON "mailbox_access"("userId");

-- CreateIndex
CREATE INDEX "mailbox_access_mailboxId_idx" ON "mailbox_access"("mailboxId");

-- CreateIndex
CREATE UNIQUE INDEX "mailbox_access_mailboxId_userId_key" ON "mailbox_access"("mailboxId", "userId");

-- CreateIndex
CREATE INDEX "outreach_identities_mailboxId_status_idx" ON "outreach_identities"("mailboxId", "status");

-- CreateIndex
CREATE INDEX "outreach_identities_userId_status_idx" ON "outreach_identities"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "user_mailboxes_userId_key" ON "user_mailboxes"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "user_mailboxes_email_key" ON "user_mailboxes"("email");

-- CreateIndex
CREATE UNIQUE INDEX "sessions_tokenHash_key" ON "sessions"("tokenHash");

-- CreateIndex
CREATE INDEX "sessions_userId_idx" ON "sessions"("userId");

-- CreateIndex
CREATE INDEX "sessions_expiresAt_idx" ON "sessions"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "auth_tokens_tokenHash_key" ON "auth_tokens"("tokenHash");

-- CreateIndex
CREATE INDEX "auth_tokens_userId_purpose_idx" ON "auth_tokens"("userId", "purpose");

-- CreateIndex
CREATE INDEX "audit_logs_entityType_entityId_idx" ON "audit_logs"("entityType", "entityId");

-- CreateIndex
CREATE INDEX "audit_logs_action_idx" ON "audit_logs"("action");

-- CreateIndex
CREATE INDEX "audit_logs_createdAt_idx" ON "audit_logs"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "settings_key_key" ON "settings"("key");

-- CreateIndex
CREATE UNIQUE INDEX "conversations_initialSendId_key" ON "conversations"("initialSendId");

-- CreateIndex
CREATE INDEX "conversations_campaignId_status_idx" ON "conversations"("campaignId", "status");

-- CreateIndex
CREATE INDEX "conversations_ownerId_status_idx" ON "conversations"("ownerId", "status");

-- CreateIndex
CREATE INDEX "conversations_recipientEmail_idx" ON "conversations"("recipientEmail");

-- CreateIndex
CREATE INDEX "conversations_status_lastMessageAt_idx" ON "conversations"("status", "lastMessageAt");

-- CreateIndex
CREATE INDEX "conversations_nextActionDueAt_idx" ON "conversations"("nextActionDueAt");

-- CreateIndex
CREATE UNIQUE INDEX "conversations_campaignId_recipientEmail_key" ON "conversations"("campaignId", "recipientEmail");

-- CreateIndex
CREATE UNIQUE INDEX "conversation_messages_messageId_key" ON "conversation_messages"("messageId");

-- CreateIndex
CREATE INDEX "conversation_messages_conversationId_sentAt_idx" ON "conversation_messages"("conversationId", "sentAt");

-- CreateIndex
CREATE INDEX "conversation_messages_inReplyTo_idx" ON "conversation_messages"("inReplyTo");

-- CreateIndex
CREATE INDEX "conversation_messages_sendId_idx" ON "conversation_messages"("sendId");

-- AddForeignKey
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contact_lists" ADD CONSTRAINT "contact_lists_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_members" ADD CONSTRAINT "campaign_members_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_members" ADD CONSTRAINT "campaign_members_contactListId_fkey" FOREIGN KEY ("contactListId") REFERENCES "contact_lists"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_contactListId_fkey" FOREIGN KEY ("contactListId") REFERENCES "contact_lists"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "templates" ADD CONSTRAINT "templates_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_contactListId_fkey" FOREIGN KEY ("contactListId") REFERENCES "contact_lists"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_mailboxId_fkey" FOREIGN KEY ("mailboxId") REFERENCES "mailbox_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_outreachIdentityId_fkey" FOREIGN KEY ("outreachIdentityId") REFERENCES "outreach_identities"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_approvalRequestedById_fkey" FOREIGN KEY ("approvalRequestedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_collaborators" ADD CONSTRAINT "campaign_collaborators_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_collaborators" ADD CONSTRAINT "campaign_collaborators_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_collaborators" ADD CONSTRAINT "campaign_collaborators_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sends" ADD CONSTRAINT "sends_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sends" ADD CONSTRAINT "sends_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sends" ADD CONSTRAINT "sends_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "templates"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sends" ADD CONSTRAINT "sends_mailboxId_fkey" FOREIGN KEY ("mailboxId") REFERENCES "mailbox_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sends" ADD CONSTRAINT "sends_sentByUserId_fkey" FOREIGN KEY ("sentByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "send_events" ADD CONSTRAINT "send_events_sendId_fkey" FOREIGN KEY ("sendId") REFERENCES "sends"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_templates" ADD CONSTRAINT "campaign_templates_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_templates" ADD CONSTRAINT "campaign_templates_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_rules" ADD CONSTRAINT "campaign_rules_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_rules" ADD CONSTRAINT "campaign_rules_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_recipient_overrides" ADD CONSTRAINT "campaign_recipient_overrides_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_recipient_overrides" ADD CONSTRAINT "campaign_recipient_overrides_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_recipient_overrides" ADD CONSTRAINT "campaign_recipient_overrides_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_sequence_steps" ADD CONSTRAINT "campaign_sequence_steps_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_sequence_steps" ADD CONSTRAINT "campaign_sequence_steps_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_recipient_states" ADD CONSTRAINT "campaign_recipient_states_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_recipient_states" ADD CONSTRAINT "campaign_recipient_states_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "enrichments" ADD CONSTRAINT "enrichments_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_invitedById_fkey" FOREIGN KEY ("invitedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mailbox_access" ADD CONSTRAINT "mailbox_access_mailboxId_fkey" FOREIGN KEY ("mailboxId") REFERENCES "mailbox_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mailbox_access" ADD CONSTRAINT "mailbox_access_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outreach_identities" ADD CONSTRAINT "outreach_identities_mailboxId_fkey" FOREIGN KEY ("mailboxId") REFERENCES "mailbox_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outreach_identities" ADD CONSTRAINT "outreach_identities_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_mailboxes" ADD CONSTRAINT "user_mailboxes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth_tokens" ADD CONSTRAINT "auth_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_initialSendId_fkey" FOREIGN KEY ("initialSendId") REFERENCES "sends"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_messages" ADD CONSTRAINT "conversation_messages_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_messages" ADD CONSTRAINT "conversation_messages_sendId_fkey" FOREIGN KEY ("sendId") REFERENCES "sends"("id") ON DELETE SET NULL ON UPDATE CASCADE;


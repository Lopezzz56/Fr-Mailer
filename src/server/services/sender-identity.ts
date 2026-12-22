import type { OutreachIdentityStatus, OutreachIdentityType, Prisma } from "@prisma/client";
import prisma from "../db.js";
import { AppError } from "../middleware/error-handler.js";
import { audit } from "../lib/audit.js";
import type { UserRole } from "../../shared/auth.js";
import { getMailboxCredentials } from "./personal-mailbox.js";
import type { Request } from "express";

type DecryptedMailbox = NonNullable<Awaited<ReturnType<typeof getMailboxCredentials>>>;

export interface ResolveCampaignSenderInput {
  user: { id: string; role: UserRole; name: string };
  mailboxId?: string | null;
  outreachIdentityId?: string | null;
  fromName?: string | null;
  fromEmail?: string | null;
  replyTo?: string | null;
  approveReplyTo?: boolean;
}

export interface ResolvedCampaignSender {
  mailboxId: string;
  outreachIdentityId: string | null;
  fromName: string;
  fromEmail: string;
  replyTo: string;
  replyToApprovedById: string | null;
  replyToApprovedAt: Date | null;
}

export type SendAuthorityResult =
  | {
      ok: true;
      mailbox: DecryptedMailbox;
      snapshot: {
        sentByUserId: string;
        mailboxId: string;
        fromNameSnapshot: string;
        fromEmailSnapshot: string;
        replyToSnapshot: string;
        outreachIdentityId: string | null;
        identityVersion: number | null;
        identityApprovedById: string | null;
      };
    }
  | {
      ok: false;
      code: string;
      reason: string;
    };

function isFounderOrOffice(role: UserRole | string): boolean {
  return role === "FOUNDER" || role === "FOUNDER_OFFICE";
}

function normalizeEmail(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

async function hasActiveMailboxAccess(mailboxId: string, userId: string): Promise<boolean> {
  const access = await prisma.mailboxAccess.findUnique({
    where: { mailboxId_userId: { mailboxId, userId } },
    select: { status: true },
  });
  return access?.status === "APPROVED";
}

export async function resolveAndValidateCampaignSender(
  input: ResolveCampaignSenderInput
): Promise<ResolvedCampaignSender> {
  const actor = await prisma.user.findUnique({
    where: { id: input.user.id },
    select: { id: true, status: true, role: true, name: true },
  });
  if (!actor || actor.status !== "ACTIVE") {
    throw AppError.forbidden("USER_INACTIVE", "Your account is inactive and cannot configure a sender identity.");
  }

  const requestedFromEmail = normalizeEmail(input.fromEmail);
  const requestedFromName = input.fromName?.trim() || null;
  const requestedReplyTo = normalizeEmail(input.replyTo);

  let mailboxId: string | null = null;
  let mailboxEmail: string;
  let resolvedFromName: string;
  let resolvedIdentityId: string | null = null;

  if (input.outreachIdentityId) {
    const identity = await prisma.outreachIdentity.findUnique({
      where: { id: input.outreachIdentityId },
      include: {
        mailbox: {
          select: { id: true, email: true, fromName: true, isActive: true },
        },
      },
    });
    if (!identity) {
      throw AppError.notFound("OUTREACH_IDENTITY_NOT_FOUND", "Selected outreach identity was not found.");
    }
    if (identity.status !== "APPROVED") {
      throw AppError.forbidden("OUTREACH_IDENTITY_NOT_APPROVED", "Selected outreach identity is not approved for sending.");
    }
    if (!identity.mailbox.isActive) {
      throw AppError.conflict("MAILBOX_INACTIVE", "The mailbox for this outreach identity is inactive.");
    }
    if (input.mailboxId && input.mailboxId !== identity.mailboxId) {
      throw AppError.badRequest("MAILBOX_IDENTITY_MISMATCH", "Selected outreach identity does not belong to the chosen mailbox.");
    }

    if (identity.userId && identity.userId !== actor.id) {
      throw AppError.forbidden("IDENTITY_IMPERSONATION_BLOCKED", "You cannot use another employee's outreach identity.");
    }
    const hasAccess = await hasActiveMailboxAccess(identity.mailboxId, actor.id);
    if (!hasAccess) {
      throw AppError.forbidden("MAILBOX_NOT_AUTHORISED", "You are not authorised to send through this mailbox.");
    }
    if (identity.identityType === "OFFICIAL_ROLE" && !identity.approvedById) {
      throw AppError.forbidden("OUTREACH_IDENTITY_NOT_APPROVED", "Official role identities require Founder or Founder Office approval.");
    }

    if (requestedFromEmail && requestedFromEmail !== identity.mailbox.email.toLowerCase()) {
      throw AppError.badRequest("FROM_EMAIL_MISMATCH", "From address must match the authorised mailbox.");
    }
    if (requestedFromName && requestedFromName.toLowerCase() !== identity.fromName.trim().toLowerCase()) {
      throw AppError.badRequest("FROM_NAME_MISMATCH", "From name must match the selected outreach identity.");
    }

    mailboxId = identity.mailboxId;
    mailboxEmail = identity.mailbox.email.toLowerCase();
    resolvedFromName = identity.fromName;
    resolvedIdentityId = identity.id;
  } else {
    const mailbox = input.mailboxId
      ? await prisma.mailboxAccount.findUnique({
          where: { id: input.mailboxId },
          select: { id: true, email: true, fromName: true, isActive: true },
        })
      : requestedFromEmail
      ? await prisma.mailboxAccount.findUnique({
          where: { email: requestedFromEmail },
          select: { id: true, email: true, fromName: true, isActive: true },
        })
      : null;

    if (!mailbox) {
      throw AppError.badRequest(
        "MAILBOX_REQUIRED",
        "Select an authorised SpaceMail mailbox. Arbitrary From addresses are not allowed."
      );
    }
    if (!mailbox.isActive) {
      throw AppError.conflict("MAILBOX_INACTIVE", "The selected mailbox is currently inactive.");
    }
    if (requestedFromEmail && requestedFromEmail !== mailbox.email.toLowerCase()) {
      throw AppError.badRequest("FROM_EMAIL_MISMATCH", "From address must match the selected authorised mailbox.");
    }

    const hasAccess = await hasActiveMailboxAccess(mailbox.id, actor.id);
    if (!hasAccess) {
      throw AppError.forbidden("MAILBOX_NOT_AUTHORISED", "You are not authorised to send from this mailbox.");
    }

    const candidateIdentities = await prisma.outreachIdentity.findMany({
      where: {
        mailboxId: mailbox.id,
        status: "APPROVED",
        OR: [{ userId: actor.id }, { userId: null, identityType: "OFFICIAL_ROLE" }],
      },
      orderBy: [{ updatedAt: "desc" }],
    });

    const matchedIdentity = requestedFromName
      ? candidateIdentities.find((i) => i.fromName.trim().toLowerCase() === requestedFromName.toLowerCase())
      : candidateIdentities.find((i) => i.userId === actor.id) ?? candidateIdentities[0];

    if (matchedIdentity) {
      resolvedFromName = matchedIdentity.fromName;
      resolvedIdentityId = matchedIdentity.id;
    } else {
      const ownName = actor.name.trim();
      const targetName = requestedFromName || ownName;
      if (targetName.toLowerCase() !== ownName.toLowerCase()) {
        throw AppError.forbidden(
          "FROM_NAME_NOT_AUTHORISED",
          "Sender name must match your own profile name or an approved outreach identity for this mailbox."
        );
      }
      const identityType: OutreachIdentityType = "SHARED_EMPLOYEE";
      const created = await prisma.outreachIdentity.create({
        data: {
          mailboxId: mailbox.id,
          userId: actor.id,
          identityType,
          fromName: ownName,
          status: "APPROVED",
          approvedById: actor.id,
          approvedAt: new Date(),
        },
      });
      resolvedFromName = created.fromName;
      resolvedIdentityId = created.id;
    }

    mailboxId = mailbox.id;
    mailboxEmail = mailbox.email.toLowerCase();
  }

  let resolvedReplyTo = mailboxEmail;
  let replyToApprovedById: string | null = null;
  let replyToApprovedAt: Date | null = null;

  if (requestedReplyTo && requestedReplyTo !== mailboxEmail) {
    if (!isFounderOrOffice(actor.role)) {
      throw AppError.forbidden(
        "REPLY_TO_APPROVAL_REQUIRED",
        "An alternative Reply-To address requires explicit Founder or Founder Office approval."
      );
    }
    if (input.approveReplyTo === false) {
      throw AppError.forbidden(
        "REPLY_TO_APPROVAL_REQUIRED",
        "Alternative Reply-To address was not approved."
      );
    }
    const replyMailbox = await prisma.mailboxAccount.findUnique({
      where: { email: requestedReplyTo },
      select: { id: true, email: true, isActive: true },
    });
    if (!replyMailbox || !replyMailbox.isActive) {
      throw AppError.badRequest(
        "REPLY_TO_NOT_MONITORED",
        "Alternative Reply-To must be an active mailbox monitored by our inbox integration."
      );
    }
    resolvedReplyTo = replyMailbox.email.toLowerCase();
    replyToApprovedById = actor.id;
    replyToApprovedAt = new Date();
  }

  return {
    mailboxId,
    outreachIdentityId: resolvedIdentityId,
    fromName: resolvedFromName,
    fromEmail: mailboxEmail,
    replyTo: resolvedReplyTo,
    replyToApprovedById,
    replyToApprovedAt,
  };
}

export async function revalidateSendAuthority(input: {
  campaign: {
    id: string;
    createdById?: string | null;
    mailboxId?: string | null;
    outreachIdentityId?: string | null;
    fromName: string;
    fromEmail?: string | null;
    replyTo: string | null;
    replyToApprovedById?: string | null;
  };
  initiatedByUserId?: string | null;
}): Promise<SendAuthorityResult> {
  const { campaign } = input;
  const actorUserId = input.initiatedByUserId ?? campaign.createdById;
  if (!actorUserId) {
    return {
      ok: false,
      code: "MISSING_INITIATING_USER",
      reason: "Campaign does not have an initiating user.",
    };
  }
  if (!campaign.fromEmail) {
    return {
      ok: false,
      code: "FROM_EMAIL_MISSING",
      reason: "Campaign does not have a From email address.",
    };
  }

  const actor = await prisma.user.findUnique({
    where: { id: actorUserId },
    select: { id: true, status: true, name: true, role: true },
  });
  if (!actor || actor.status !== "ACTIVE") {
    return {
      ok: false,
      code: "USER_INACTIVE",
      reason: "Initiating sender account is disabled or no longer active.",
    };
  }

  const mailboxRecord = campaign.mailboxId
    ? await prisma.mailboxAccount.findUnique({
        where: { id: campaign.mailboxId },
        select: { id: true, email: true, fromName: true, isActive: true },
      })
    : await prisma.mailboxAccount.findUnique({
        where: { email: campaign.fromEmail.trim().toLowerCase() },
        select: { id: true, email: true, fromName: true, isActive: true },
      });

  if (!mailboxRecord || !mailboxRecord.isActive) {
    return {
      ok: false,
      code: "MAILBOX_INACTIVE",
      reason: "Configured sending mailbox is missing or inactive.",
    };
  }

  if (campaign.fromEmail.trim().toLowerCase() !== mailboxRecord.email.toLowerCase()) {
    return {
      ok: false,
      code: "FROM_EMAIL_MISMATCH",
      reason: `Campaign From (${campaign.fromEmail}) does not match mailbox (${mailboxRecord.email}).`,
    };
  }

  const hasAccess = await hasActiveMailboxAccess(mailboxRecord.id, actor.id);
  if (!hasAccess) {
    return {
      ok: false,
      code: "MAILBOX_ACCESS_REVOKED",
      reason: `${actor.name} does not have active authorisation to send via ${mailboxRecord.email}.`,
    };
  }

  let fromNameSnapshot = campaign.fromName;
  let outreachIdentityId: string | null = campaign.outreachIdentityId ?? null;
  let identityVersion: number | null = null;
  let identityApprovedById: string | null = null;

  if (outreachIdentityId) {
    const identity = await prisma.outreachIdentity.findUnique({
      where: { id: outreachIdentityId },
    });
    if (!identity || identity.status !== "APPROVED" || identity.mailboxId !== mailboxRecord.id) {
      return {
        ok: false,
        code: "OUTREACH_IDENTITY_REVOKED",
        reason: "Selected outreach identity is revoked or no longer approved.",
      };
    }
    if (identity.userId && identity.userId !== actor.id) {
      return {
        ok: false,
        code: "IDENTITY_IMPERSONATION_BLOCKED",
        reason: "Selected outreach identity belongs to a different employee.",
      };
    }
    if (identity.identityType === "OFFICIAL_ROLE" && !identity.approvedById) {
      return {
        ok: false,
        code: "OUTREACH_IDENTITY_NOT_APPROVED",
        reason: "Official role identity lacks approval.",
      };
    }
    fromNameSnapshot = identity.fromName;
    identityVersion = identity.version;
    identityApprovedById = identity.approvedById;
  } else {
    const revokedIdentity = await prisma.outreachIdentity.findFirst({
      where: {
        mailboxId: mailboxRecord.id,
        userId: actor.id,
        fromName: campaign.fromName,
        status: "REVOKED",
      },
      select: { id: true },
    });
    if (revokedIdentity) {
      return {
        ok: false,
        code: "OUTREACH_IDENTITY_REVOKED",
        reason: "Sender outreach identity has been revoked.",
      };
    }
  }

  const effectiveReplyTo = normalizeEmail(campaign.replyTo) ?? mailboxRecord.email.toLowerCase();
  if (effectiveReplyTo !== mailboxRecord.email.toLowerCase()) {
    if (!campaign.replyToApprovedById) {
      return {
        ok: false,
        code: "REPLY_TO_NOT_APPROVED",
        reason: `Alternative Reply-To (${effectiveReplyTo}) lacks Founder Office approval.`,
      };
    }
    const replyMailbox = await prisma.mailboxAccount.findUnique({
      where: { email: effectiveReplyTo },
      select: { id: true, isActive: true },
    });
    if (!replyMailbox || !replyMailbox.isActive) {
      return {
        ok: false,
        code: "REPLY_TO_NOT_MONITORED",
        reason: `Alternative Reply-To (${effectiveReplyTo}) is not an active monitored mailbox.`,
      };
    }
  }

  const decrypted = await getMailboxCredentials(mailboxRecord.id, fromNameSnapshot);
  if (!decrypted) {
    return {
      ok: false,
      code: "MAILBOX_CREDENTIALS_MISSING",
      reason: "Unable to decrypt credentials for the authorised mailbox.",
    };
  }

  return {
    ok: true,
    mailbox: decrypted,
    snapshot: {
      sentByUserId: actor.id,
      mailboxId: mailboxRecord.id,
      fromNameSnapshot,
      fromEmailSnapshot: mailboxRecord.email.toLowerCase(),
      replyToSnapshot: effectiveReplyTo,
      outreachIdentityId,
      identityVersion,
      identityApprovedById,
    },
  };
}

export async function createOrApproveOutreachIdentity(
  req: Request,
  input: {
    mailboxId: string;
    userId?: string | null;
    identityType: OutreachIdentityType;
    fromName: string;
  }
) {
  const actor = req.user!;
  if (!isFounderOrOffice(actor.role)) {
    throw AppError.forbidden("FORBIDDEN", "Only Founder or Founder Office can approve outreach identities.");
  }
  const mailbox = await prisma.mailboxAccount.findUnique({
    where: { id: input.mailboxId },
    select: { id: true, isActive: true },
  });
  if (!mailbox || !mailbox.isActive) {
    throw AppError.notFound("MAILBOX_NOT_FOUND", "Active mailbox not found.");
  }
  if (input.identityType !== "OFFICIAL_ROLE" && !input.userId) {
    throw AppError.badRequest("USER_REQUIRED", "A userId is required for personal or shared-employee identities.");
  }

  const trimmedName = input.fromName.trim();
  const existing = await prisma.outreachIdentity.findFirst({
    where: {
      mailboxId: input.mailboxId,
      userId: input.userId ?? null,
      identityType: input.identityType,
      fromName: trimmedName,
    },
  });

  const now = new Date();
  const identity = existing
    ? await prisma.outreachIdentity.update({
        where: { id: existing.id },
        data: {
          status: "APPROVED",
          approvedById: actor.id,
          approvedAt: now,
          revokedById: null,
          revokedAt: null,
          version: { increment: 1 },
        },
      })
    : await prisma.outreachIdentity.create({
        data: {
          mailboxId: input.mailboxId,
          userId: input.userId ?? null,
          identityType: input.identityType,
          fromName: trimmedName,
          status: "APPROVED" satisfies OutreachIdentityStatus,
          approvedById: actor.id,
          approvedAt: now,
        },
      });

  await audit(req, {
    action: "outreach_identity.approve",
    entityType: "OutreachIdentity",
    entityId: identity.id,
    metadata: {
      mailboxId: identity.mailboxId,
      userId: identity.userId,
      identityType: identity.identityType,
      fromName: identity.fromName,
      version: identity.version,
    },
  });

  return identity;
}

export async function revokeOutreachIdentity(req: Request, identityId: string) {
  const actor = req.user!;
  if (!isFounderOrOffice(actor.role)) {
    throw AppError.forbidden("FORBIDDEN", "Only Founder or Founder Office can revoke outreach identities.");
  }
  const existing = await prisma.outreachIdentity.findUnique({ where: { id: identityId } });
  if (!existing) {
    throw AppError.notFound("OUTREACH_IDENTITY_NOT_FOUND", "Outreach identity not found.");
  }
  const updated = await prisma.outreachIdentity.update({
    where: { id: identityId },
    data: {
      status: "REVOKED",
      revokedById: actor.id,
      revokedAt: new Date(),
    },
  });
  await audit(req, {
    action: "outreach_identity.revoke",
    entityType: "OutreachIdentity",
    entityId: identityId,
    metadata: { mailboxId: existing.mailboxId, userId: existing.userId, fromName: existing.fromName },
  });
  return updated;
}

export async function listOutreachIdentities(mailboxId?: string) {
  return prisma.outreachIdentity.findMany({
    where: mailboxId ? { mailboxId } : undefined,
    include: {
      mailbox: { select: { id: true, email: true, fromName: true, isActive: true } },
      user: { select: { id: true, name: true, email: true, role: true, status: true } },
    },
    orderBy: [{ createdAt: "desc" }],
  });
}

export async function deactivateUserIdentitiesAndPauseOutreach(
  userId: string,
  adminUserId: string,
  tx: Prisma.TransactionClient
) {
  const now = new Date();
  const [revokedAccess, revokedIdentities, activeCampaigns] = await Promise.all([
    tx.mailboxAccess.updateMany({
      where: { userId, status: { not: "REVOKED" } },
      data: { status: "REVOKED", revokedById: adminUserId, revokedAt: now },
    }),
    tx.outreachIdentity.updateMany({
      where: { userId, status: { not: "REVOKED" } },
      data: { status: "REVOKED", revokedById: adminUserId, revokedAt: now },
    }),
    tx.campaign.findMany({
      where: { createdById: userId, status: { in: ["SENDING", "APPROVED", "PENDING_APPROVAL"] } },
      select: { id: true, status: true },
    }),
  ]);

  const campaignIds = activeCampaigns.map((c) => c.id);
  if (campaignIds.length > 0) {
    await tx.campaign.updateMany({
      where: { id: { in: campaignIds }, status: { in: ["SENDING", "APPROVED"] } },
      data: {
        status: "PAUSED",
        pausedReason: "Sender deactivated — reassign an authorised sender before resuming.",
      },
    });
    await tx.campaignRecipientState.updateMany({
      where: {
        campaignId: { in: campaignIds },
        state: { in: ["PENDING_INITIAL", "FOLLOW_UP_SCHEDULED", "AWAITING_APPROVAL"] },
      },
      data: { state: "PAUSED" },
    });
  }

  return {
    revokedAccessCount: revokedAccess.count,
    revokedIdentityCount: revokedIdentities.count,
    pausedCampaignIds: campaignIds,
  };
}

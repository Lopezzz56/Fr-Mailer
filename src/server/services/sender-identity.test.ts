import { describe, it, expect, vi, beforeEach } from "vitest";
import prisma from "../db.js";
import * as personalMailbox from "./personal-mailbox.js";
import {
  resolveAndValidateCampaignSender,
  revalidateSendAuthority,
  deactivateUserIdentitiesAndPauseOutreach,
} from "./sender-identity.js";
import { approveFollowUpSend, approveAllPendingFollowUps } from "./sequence-service.js";
import { assertEditable } from "./campaign-service.js";
import { canAccessTemplate, canAccessList } from "../lib/resource-visibility.js";

describe("Phase A — Sender Identity Enforcement (Unit)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("allows an authorised employee to send through a shared mailbox using their own name", async () => {
    vi.spyOn(prisma.user, "findUnique").mockResolvedValue({
      id: "user-emp-1",
      status: "ACTIVE",
      role: "EMPLOYEE",
      name: "Aditi Verma",
    } as any);
    vi.spyOn(prisma.mailboxAccount, "findUnique").mockResolvedValue({
      id: "mb-shared",
      email: "founderoffice@focusrealm.org",
      fromName: "FocusRealm Founder Office",
      isActive: true,
    } as any);
    vi.spyOn(prisma.mailboxAccess, "findUnique").mockResolvedValue({
      status: "APPROVED",
    } as any);
    vi.spyOn(prisma.outreachIdentity, "findMany").mockResolvedValue([] as any);
    const createIdentitySpy = vi.spyOn(prisma.outreachIdentity, "create").mockResolvedValue({
      id: "id-aditi",
      mailboxId: "mb-shared",
      userId: "user-emp-1",
      identityType: "SHARED_EMPLOYEE",
      fromName: "Aditi Verma",
      status: "APPROVED",
      version: 1,
    } as any);

    const res = await resolveAndValidateCampaignSender({
      user: { id: "user-emp-1", role: "EMPLOYEE", name: "Aditi Verma" },
      mailboxId: "mb-shared",
      fromName: "Aditi Verma",
    });

    expect(createIdentitySpy).toHaveBeenCalledOnce();
    expect(res).toMatchObject({
      mailboxId: "mb-shared",
      outreachIdentityId: "id-aditi",
      fromName: "Aditi Verma",
      fromEmail: "founderoffice@focusrealm.org",
      replyTo: "founderoffice@focusrealm.org",
      replyToApprovedById: null,
    });
  });

  it("rejects an unauthorised employee from using another mailbox", async () => {
    vi.spyOn(prisma.user, "findUnique").mockResolvedValue({
      id: "user-emp-2",
      status: "ACTIVE",
      role: "EMPLOYEE",
      name: "Rohan",
    } as any);
    vi.spyOn(prisma.mailboxAccount, "findUnique").mockResolvedValue({
      id: "mb-founder",
      email: "founder@focusrealm.org",
      fromName: "Sehej Sharma",
      isActive: true,
    } as any);
    vi.spyOn(prisma.mailboxAccess, "findUnique").mockResolvedValue(null);

    await expect(
      resolveAndValidateCampaignSender({
        user: { id: "user-emp-2", role: "EMPLOYEE", name: "Rohan" },
        mailboxId: "mb-founder",
        fromName: "Rohan",
      })
    ).rejects.toThrow(/not authorised/i);
  });

  it("rejects arbitrary From addresses and employee name impersonation", async () => {
    vi.spyOn(prisma.user, "findUnique").mockResolvedValue({
      id: "user-emp-1",
      status: "ACTIVE",
      role: "EMPLOYEE",
      name: "Aditi Verma",
    } as any);
    vi.spyOn(prisma.mailboxAccount, "findUnique").mockResolvedValue({
      id: "mb-shared",
      email: "founderoffice@focusrealm.org",
      fromName: "FocusRealm Founder Office",
      isActive: true,
    } as any);
    vi.spyOn(prisma.mailboxAccess, "findUnique").mockResolvedValue({
      status: "APPROVED",
    } as any);
    vi.spyOn(prisma.outreachIdentity, "findMany").mockResolvedValue([] as any);

    await expect(
      resolveAndValidateCampaignSender({
        user: { id: "user-emp-1", role: "EMPLOYEE", name: "Aditi Verma" },
        mailboxId: "mb-shared",
        fromEmail: "spoof@evil.com",
        fromName: "Aditi Verma",
      })
    ).rejects.toThrow(/must match/i);

    await expect(
      resolveAndValidateCampaignSender({
        user: { id: "user-emp-1", role: "EMPLOYEE", name: "Aditi Verma" },
        mailboxId: "mb-shared",
        fromName: "Sehej Sharma",
      })
    ).rejects.toThrow(/own profile name/i);
  });

  it("requires Founder/Founder Office approval and active monitored mailbox for alternative Reply-To", async () => {
    vi.spyOn(prisma.user, "findUnique").mockResolvedValue({
      id: "user-emp-1",
      status: "ACTIVE",
      role: "EMPLOYEE",
      name: "Aditi Verma",
    } as any);
    vi.spyOn(prisma.mailboxAccount, "findUnique").mockResolvedValue({
      id: "mb-shared",
      email: "founderoffice@focusrealm.org",
      fromName: "FocusRealm Founder Office",
      isActive: true,
    } as any);
    vi.spyOn(prisma.mailboxAccess, "findUnique").mockResolvedValue({
      status: "APPROVED",
    } as any);
    vi.spyOn(prisma.outreachIdentity, "findMany").mockResolvedValue([
      {
        id: "id-aditi",
        mailboxId: "mb-shared",
        userId: "user-emp-1",
        identityType: "SHARED_EMPLOYEE",
        fromName: "Aditi Verma",
        status: "APPROVED",
        version: 1,
      },
    ] as any);

    await expect(
      resolveAndValidateCampaignSender({
        user: { id: "user-emp-1", role: "EMPLOYEE", name: "Aditi Verma" },
        mailboxId: "mb-shared",
        fromName: "Aditi Verma",
        replyTo: "other@focusrealm.org",
      })
    ).rejects.toThrow(/Founder or Founder Office approval/i);

    // Now test Founder approving an active monitored mailbox as Reply-To
    vi.spyOn(prisma.user, "findUnique").mockResolvedValue({
      id: "user-founder",
      status: "ACTIVE",
      role: "FOUNDER",
      name: "Sehej Sharma",
    } as any);
    vi.spyOn(prisma.mailboxAccount, "findUnique")
      .mockResolvedValueOnce({
        id: "mb-shared",
        email: "founderoffice@focusrealm.org",
        fromName: "FocusRealm Founder Office",
        isActive: true,
      } as any)
      .mockResolvedValueOnce({
        id: "mb-press",
        email: "press@misehotel.com",
        isActive: true,
      } as any);
    vi.spyOn(prisma.outreachIdentity, "findMany").mockResolvedValue([
      {
        id: "id-sehej",
        mailboxId: "mb-shared",
        userId: "user-founder",
        identityType: "PERSONAL",
        fromName: "Sehej Sharma",
        status: "APPROVED",
        version: 1,
      },
    ] as any);

    const approved = await resolveAndValidateCampaignSender({
      user: { id: "user-founder", role: "FOUNDER", name: "Sehej Sharma" },
      mailboxId: "mb-shared",
      fromName: "Sehej Sharma",
      replyTo: "press@misehotel.com",
      approveReplyTo: true,
    });
    expect(approved.replyTo).toBe("press@misehotel.com");
    expect(approved.replyToApprovedById).toBe("user-founder");
  });

  it("revalidates send authority at send time and blocks revoked access or disabled users", async () => {
    vi.spyOn(prisma.user, "findUnique").mockResolvedValue({
      id: "user-1",
      status: "DISABLED",
      name: "Disabled User",
      role: "EMPLOYEE",
    } as any);

    const disabledRes = await revalidateSendAuthority({
      campaign: {
        id: "camp-1",
        createdById: "user-1",
        mailboxId: "mb-1",
        fromName: "Disabled User",
        fromEmail: "founderoffice@focusrealm.org",
        replyTo: null,
      },
    });
    expect(disabledRes).toMatchObject({ ok: false, code: "USER_INACTIVE" });

    // Active user, revoked mailbox access
    vi.spyOn(prisma.user, "findUnique").mockResolvedValue({
      id: "user-1",
      status: "ACTIVE",
      name: "Sehej Sharma",
      role: "FOUNDER",
    } as any);
    vi.spyOn(prisma.mailboxAccount, "findUnique").mockResolvedValue({
      id: "mb-1",
      email: "founderoffice@focusrealm.org",
      fromName: "FocusRealm Founder Office",
      isActive: true,
    } as any);
    vi.spyOn(prisma.mailboxAccess, "findUnique").mockResolvedValue({
      status: "REVOKED",
    } as any);

    const revokedRes = await revalidateSendAuthority({
      campaign: {
        id: "camp-1",
        createdById: "user-1",
        mailboxId: "mb-1",
        fromName: "Sehej Sharma",
        fromEmail: "founderoffice@focusrealm.org",
        replyTo: null,
      },
    });
    expect(revokedRes).toMatchObject({ ok: false, code: "MAILBOX_ACCESS_REVOKED" });

    // Valid access + approved OutreachIdentity returns immutable snapshot
    vi.spyOn(prisma.mailboxAccess, "findUnique").mockResolvedValue({
      status: "APPROVED",
    } as any);
    vi.spyOn(prisma.outreachIdentity, "findUnique").mockResolvedValue({
      id: "id-1",
      mailboxId: "mb-1",
      userId: "user-1",
      identityType: "SHARED_EMPLOYEE",
      fromName: "Sehej Sharma",
      status: "APPROVED",
      version: 3,
      approvedById: "admin-1",
    } as any);
    vi.spyOn(personalMailbox, "getMailboxCredentials").mockResolvedValue({
      accountId: "mb-1",
      userId: "user-1",
      email: "founderoffice@focusrealm.org",
      password: "secret",
      fromName: "Sehej Sharma",
      smtpHost: "mail.spacemail.com",
      smtpPort: 465,
      smtpSecure: true,
      imapHost: "mail.spacemail.com",
      imapPort: 993,
    } as any);

    const validRes = await revalidateSendAuthority({
      campaign: {
        id: "camp-1",
        createdById: "user-1",
        mailboxId: "mb-1",
        outreachIdentityId: "id-1",
        fromName: "Sehej Sharma",
        fromEmail: "founderoffice@focusrealm.org",
        replyTo: null,
      },
    });
    expect(validRes.ok).toBe(true);
    if (validRes.ok) {
      expect(validRes.snapshot).toEqual({
        sentByUserId: "user-1",
        mailboxId: "mb-1",
        fromNameSnapshot: "Sehej Sharma",
        fromEmailSnapshot: "founderoffice@focusrealm.org",
        replyToSnapshot: "founderoffice@focusrealm.org",
        outreachIdentityId: "id-1",
        identityVersion: 3,
        identityApprovedById: "admin-1",
      });
    }
  });

  it("revokes identities and pauses active campaigns on employee deactivation", async () => {
    const mockTx = {
      mailboxAccess: { updateMany: vi.fn().mockResolvedValue({ count: 2 }) },
      outreachIdentity: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      campaign: {
        findMany: vi.fn().mockResolvedValue([{ id: "camp-active", status: "SENDING" }]),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      campaignRecipientState: { updateMany: vi.fn().mockResolvedValue({ count: 5 }) },
    } as any;

    const result = await deactivateUserIdentitiesAndPauseOutreach("emp-1", "founder-1", mockTx);
    expect(result).toEqual({
      revokedAccessCount: 2,
      revokedIdentityCount: 1,
      pausedCampaignIds: ["camp-active"],
    });
    expect(mockTx.mailboxAccess.updateMany).toHaveBeenCalledOnce();
    expect(mockTx.outreachIdentity.updateMany).toHaveBeenCalledOnce();
    expect(mockTx.campaign.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PAUSED" }),
      })
    );
    expect(mockTx.campaignRecipientState.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { state: "PAUSED" },
      })
    );
  });

  it("blocks follow-up approval on paused or sender-mismatched campaigns (Sehej's Putreach safeguard)", async () => {
    vi.spyOn(prisma.send, "findUnique").mockResolvedValue({
      id: "send-fu-1",
      campaignId: "camp-sehej",
      email: "lead@hotel.com",
      status: "PENDING",
      campaign: {
        id: "camp-sehej",
        status: "PAUSED",
        pausedReason: "Sender identity mismatch",
        createdById: "sehej-id",
        mailboxId: "mb-fo",
        fromName: "Sehej Sharma",
        fromEmail: "founderoffice@focusrealm.org",
        replyTo: null,
      },
    } as any);

    await expect(approveFollowUpSend("camp-sehej", "send-fu-1")).rejects.toThrow(/Sender identity mismatch/i);

    vi.spyOn(prisma.campaign, "findUnique").mockResolvedValue({
      id: "camp-sehej",
      status: "PAUSED",
      pausedReason: "Sender identity mismatch",
      createdById: "sehej-id",
      mailboxId: "mb-fo",
      fromName: "Sehej Sharma",
      fromEmail: "founderoffice@focusrealm.org",
      replyTo: null,
    } as any);

    await expect(approveAllPendingFollowUps("camp-sehej")).rejects.toThrow(/Sender identity mismatch/i);
  });

  it("allows Founder to edit PENDING_APPROVAL campaigns and inspect personal resources without silently approving", async () => {
    vi.spyOn(prisma.campaign, "findUnique").mockResolvedValue({
      id: "camp-review",
      status: "PENDING_APPROVAL",
      template: {},
      campaignTemplates: [],
      rules: [],
      recipientOverrides: [],
      sequenceSteps: [],
    } as any);

    const founderEdit = await assertEditable("camp-review", { role: "FOUNDER" });
    expect(founderEdit.status).toBe("PENDING_APPROVAL");

    await expect(assertEditable("camp-review", { role: "EMPLOYEE" })).rejects.toThrow(/Withdraw the approval request/i);

    expect(canAccessTemplate({ id: "t1", scope: "PERSONAL", createdById: "emp-1" }, { id: "founder-1", role: "FOUNDER" })).toBe(true);
    expect(canAccessList({ id: "l1", createdById: "emp-1", isShared: false }, { id: "founder-1", role: "FOUNDER" })).toBe(true);
  });
});

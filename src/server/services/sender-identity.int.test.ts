import { describe, it, expect, beforeEach, afterEach } from "vitest";
import prisma from "../db.js";
import { encryptMailboxPassword } from "./personal-mailbox.js";
import { setTransport, type MailTransport, type OutgoingMessage } from "./mailer.js";
import {
  resolveAndValidateCampaignSender,
  revalidateSendAuthority,
  deactivateUserIdentitiesAndPauseOutreach,
  createOrApproveOutreachIdentity,
} from "./sender-identity.js";
import { assertEditable, reassignCampaign } from "./campaign-service.js";
import { sendOneDetailed } from "./send-worker.js";

class FakeTransport implements MailTransport {
  public sent: OutgoingMessage[] = [];
  async send(message: OutgoingMessage) {
    this.sent.push(message);
    return { response: "250 2.0.0 OK queued" };
  }
  async verify() {}
  close() {}
}

describe("Phase A — Sender Identity Enforcement (PostgreSQL Integration)", () => {
  let fakeTransport: FakeTransport;
  let founder: { id: string; email: string; name: string; role: "FOUNDER" };
  let empA: { id: string; email: string; name: string; role: "EMPLOYEE" };
  let empB: { id: string; email: string; name: string; role: "EMPLOYEE" };
  let sharedMailbox: { id: string; email: string };
  let monitoredMailbox: { id: string; email: string };

  beforeEach(async () => {
    fakeTransport = new FakeTransport();
    setTransport(fakeTransport);

    const suffix = Date.now().toString(36);
    founder = (await prisma.user.create({
      data: {
        email: `founder-${suffix}@focusrealm.org`,
        name: "Sehej Sharma",
        role: "FOUNDER",
        status: "ACTIVE",
        passwordHash: "hash",
      },
    })) as any;

    empA = (await prisma.user.create({
      data: {
        email: `empa-${suffix}@focusrealm.org`,
        name: "Aditi Verma",
        role: "EMPLOYEE",
        status: "ACTIVE",
        passwordHash: "hash",
      },
    })) as any;

    empB = (await prisma.user.create({
      data: {
        email: `empb-${suffix}@focusrealm.org`,
        name: "Rohan Mehta",
        role: "EMPLOYEE",
        status: "ACTIVE",
        passwordHash: "hash",
      },
    })) as any;

    sharedMailbox = await prisma.mailboxAccount.create({
      data: {
        email: `office-${suffix}@focusrealm.org`,
        fromName: "FocusRealm Office",
        encryptedPassword: encryptMailboxPassword("dummy-pass"),
        isActive: true,
        lastVerifiedAt: new Date(),
      },
    });

    monitoredMailbox = await prisma.mailboxAccount.create({
      data: {
        email: `press-${suffix}@misehotel.com`,
        fromName: "MISE Press",
        encryptedPassword: encryptMailboxPassword("dummy-pass"),
        isActive: true,
        lastVerifiedAt: new Date(),
      },
    });

    await prisma.mailboxAccess.createMany({
      data: [
        { mailboxId: sharedMailbox.id, userId: founder.id, senderName: founder.name, status: "APPROVED", approvedById: founder.id, approvedAt: new Date() },
        { mailboxId: sharedMailbox.id, userId: empA.id, senderName: empA.name, status: "APPROVED", approvedById: founder.id, approvedAt: new Date() },
        { mailboxId: monitoredMailbox.id, userId: founder.id, senderName: founder.name, status: "APPROVED", approvedById: founder.id, approvedAt: new Date() },
      ],
    });
  });

  afterEach(async () => {
    setTransport(null as any);
  });

  it("allows authorised employee on shared mailbox and blocks unauthorised employee", async () => {
    const resolved = await resolveAndValidateCampaignSender({
      user: empA,
      mailboxId: sharedMailbox.id,
      fromName: empA.name,
    });
    expect(resolved.fromEmail).toBe(sharedMailbox.email);
    expect(resolved.fromName).toBe(empA.name);
    expect(resolved.replyTo).toBe(sharedMailbox.email);

    await expect(
      resolveAndValidateCampaignSender({
        user: empB,
        mailboxId: sharedMailbox.id,
        fromName: empB.name,
      })
    ).rejects.toThrow(/not authorised/i);
  });

  it("records immutable sender snapshots on Send even if user profile changes later", async () => {
    const resolved = await resolveAndValidateCampaignSender({
      user: empA,
      mailboxId: sharedMailbox.id,
      fromName: empA.name,
    });

    const template = await prisma.template.create({
      data: { name: "T1", subject: "Hello", bodyHtml: "<p>Hi</p>", bodyText: "Hi", createdById: empA.id },
    });
    const list = await prisma.contactList.create({
      data: { name: "L1", createdById: empA.id },
    });
    const contact = await prisma.contact.create({
      data: { email: `lead-${Date.now()}@hotel.com`, firstName: "Lead", createdById: empA.id },
    });
    const campaign = await prisma.campaign.create({
      data: {
        name: "EmpA Campaign",
        status: "SENDING",
        templateId: template.id,
        contactListId: list.id,
        fromName: resolved.fromName,
        fromEmail: resolved.fromEmail,
        mailboxId: resolved.mailboxId,
        outreachIdentityId: resolved.outreachIdentityId,
        replyTo: resolved.replyTo,
        createdById: empA.id,
      },
    });
    const send = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        mailboxId: resolved.mailboxId,
        sentByUserId: empA.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Hello",
        html: "<p>Hi</p>",
        text: "Hi",
        messageId: `<msg-${Date.now()}@focusrealm.org>`,
        status: "PENDING",
        stepIndex: 0,
        approvedAt: new Date(),
        scheduledFor: new Date(Date.now() - 1000),
      },
    });

    const outcome = await sendOneDetailed(campaign);
    expect(outcome).toBe("sent");

    // Mutate user name & identity later
    await prisma.user.update({ where: { id: empA.id }, data: { name: "Changed Name" } });
    const storedSend = await prisma.send.findUniqueOrThrow({ where: { id: send.id } });
    expect(storedSend.fromNameSnapshot).toBe("Aditi Verma");
    expect(storedSend.fromEmailSnapshot).toBe(sharedMailbox.email);
    expect(storedSend.replyToSnapshot).toBe(sharedMailbox.email);
    expect(storedSend.sentByUserId).toBe(empA.id);
    expect(storedSend.outreachIdentityId).toBe(resolved.outreachIdentityId);
  });

  it("blocks pending sends when access is revoked after approval or employee is deactivated", async () => {
    const resolved = await resolveAndValidateCampaignSender({
      user: empA,
      mailboxId: sharedMailbox.id,
      fromName: empA.name,
    });
    const template = await prisma.template.create({
      data: { name: "T2", subject: "Hello", bodyHtml: "<p>Hi</p>", bodyText: "Hi", createdById: empA.id },
    });
    const list = await prisma.contactList.create({
      data: { name: "L2", createdById: empA.id },
    });
    const contact = await prisma.contact.create({
      data: { email: `lead2-${Date.now()}@hotel.com`, firstName: "Lead2", createdById: empA.id },
    });
    const campaign = await prisma.campaign.create({
      data: {
        name: "Revoked Campaign",
        status: "SENDING",
        templateId: template.id,
        contactListId: list.id,
        fromName: resolved.fromName,
        fromEmail: resolved.fromEmail,
        mailboxId: resolved.mailboxId,
        outreachIdentityId: resolved.outreachIdentityId,
        replyTo: resolved.replyTo,
        createdById: empA.id,
      },
    });
    const send = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        mailboxId: resolved.mailboxId,
        sentByUserId: empA.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Hello",
        html: "<p>Hi</p>",
        text: "Hi",
        messageId: `<msg2-${Date.now()}@focusrealm.org>`,
        status: "PENDING",
        stepIndex: 0,
        approvedAt: new Date(),
        scheduledFor: new Date(Date.now() - 1000),
      },
    });

    await prisma.$transaction((tx) => deactivateUserIdentitiesAndPauseOutreach(empA.id, founder.id, tx));
    await prisma.user.update({ where: { id: empA.id }, data: { status: "DISABLED" } });

    const authority = await revalidateSendAuthority({ campaign, initiatedByUserId: empA.id });
    expect(authority.ok).toBe(false);
    const updatedCampaign = await prisma.campaign.findUniqueOrThrow({ where: { id: campaign.id } });
    expect(updatedCampaign.status).toBe("PAUSED");
    expect(fakeTransport.sent.length).toBe(0);
    const untouchedSend = await prisma.send.findUniqueOrThrow({ where: { id: send.id } });
    expect(untouchedSend.status).toBe("PENDING");
  });

  it("enforces Reply-To restrictions and preserves legacy misconfigured campaigns without silent migration", async () => {
    await expect(
      resolveAndValidateCampaignSender({
        user: empA,
        mailboxId: sharedMailbox.id,
        fromName: empA.name,
        replyTo: monitoredMailbox.email,
      })
    ).rejects.toThrow(/Founder or Founder Office approval/i);

    const approvedAlt = await resolveAndValidateCampaignSender({
      user: founder,
      mailboxId: sharedMailbox.id,
      fromName: founder.name,
      replyTo: monitoredMailbox.email,
      approveReplyTo: true,
    });
    expect(approvedAlt.replyTo).toBe(monitoredMailbox.email);
    expect(approvedAlt.replyToApprovedById).toBe(founder.id);

    // Legacy campaign where empB owns it but has no MailboxAccess to sharedMailbox
    const template = await prisma.template.create({
      data: { name: "T3", subject: "Hello", bodyHtml: "<p>Hi</p>", bodyText: "Hi", createdById: empB.id },
    });
    const list = await prisma.contactList.create({
      data: { name: "L3", createdById: empB.id },
    });
    const legacyCampaign = await prisma.campaign.create({
      data: {
        name: "Legacy Misconfigured",
        status: "SENDING",
        templateId: template.id,
        contactListId: list.id,
        fromName: empB.name,
        fromEmail: sharedMailbox.email,
        mailboxId: sharedMailbox.id,
        createdById: empB.id,
      },
    });

    const check = await revalidateSendAuthority({ campaign: legacyCampaign });
    expect(check).toMatchObject({ ok: false, code: "MAILBOX_ACCESS_REVOKED" });
  });

  it("handles concurrent worker claims atomically without duplicate sends", async () => {
    const resolved = await resolveAndValidateCampaignSender({
      user: empA,
      mailboxId: sharedMailbox.id,
      fromName: empA.name,
    });
    const template = await prisma.template.create({
      data: { name: "T4", subject: "Hello", bodyHtml: "<p>Hi</p>", bodyText: "Hi", createdById: empA.id },
    });
    const list = await prisma.contactList.create({
      data: { name: "L4", createdById: empA.id },
    });
    const contact = await prisma.contact.create({
      data: { email: `lead4-${Date.now()}@hotel.com`, firstName: "Lead4", createdById: empA.id },
    });
    const campaign = await prisma.campaign.create({
      data: {
        name: "Concurrent Campaign",
        status: "SENDING",
        templateId: template.id,
        contactListId: list.id,
        fromName: resolved.fromName,
        fromEmail: resolved.fromEmail,
        mailboxId: resolved.mailboxId,
        outreachIdentityId: resolved.outreachIdentityId,
        replyTo: resolved.replyTo,
        createdById: empA.id,
      },
    });
    await prisma.send.create({
      data: {
        campaignId: campaign.id,
        mailboxId: resolved.mailboxId,
        sentByUserId: empA.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Hello",
        html: "<p>Hi</p>",
        text: "Hi",
        messageId: `<msg4-${Date.now()}@focusrealm.org>`,
        status: "PENDING",
        stepIndex: 0,
        approvedAt: new Date(),
        scheduledFor: new Date(Date.now() - 1000),
      },
    });

    const [r1, r2] = await Promise.all([sendOneDetailed(campaign), sendOneDetailed(campaign)]);
    expect([r1, r2].sort()).toEqual(["empty", "sent"]);
    expect(fakeTransport.sent.length).toBe(1);
  });

  it("supports multiple employees on a shared mailbox, blocks cross-employee impersonation and arbitrary From, and enforces OFFICIAL_ROLE approval", async () => {
    // Grant empB approved access to sharedMailbox as well
    await prisma.mailboxAccess.create({
      data: {
        mailboxId: sharedMailbox.id,
        userId: empB.id,
        senderName: empB.name,
        status: "APPROVED",
        approvedById: founder.id,
        approvedAt: new Date(),
      },
    });

    const resA = await resolveAndValidateCampaignSender({
      user: empA,
      mailboxId: sharedMailbox.id,
      fromName: empA.name,
    });
    const resB = await resolveAndValidateCampaignSender({
      user: empB,
      mailboxId: sharedMailbox.id,
      fromName: empB.name,
    });
    expect(resA.fromEmail).toBe(sharedMailbox.email);
    expect(resB.fromEmail).toBe(sharedMailbox.email);
    expect(resA.fromName).toBe("Aditi Verma");
    expect(resB.fromName).toBe("Rohan Mehta");
    expect(resA.outreachIdentityId).not.toBe(resB.outreachIdentityId);

    // Cross-employee impersonation: empB trying to use empA's identityId or empA's name
    await expect(
      resolveAndValidateCampaignSender({
        user: empB,
        outreachIdentityId: resA.outreachIdentityId,
      })
    ).rejects.toThrow(/cannot use another employee/i);

    await expect(
      resolveAndValidateCampaignSender({
        user: empB,
        mailboxId: sharedMailbox.id,
        fromName: "Aditi Verma",
      })
    ).rejects.toThrow(/own profile name/i);

    // Arbitrary From email rejected
    await expect(
      resolveAndValidateCampaignSender({
        user: empA,
        mailboxId: sharedMailbox.id,
        fromEmail: "spoofed@external.com",
        fromName: empA.name,
      })
    ).rejects.toThrow(/must match/i);

    // Unapproved OFFICIAL_ROLE identity rejected; approved OFFICIAL_ROLE succeeds
    const unapprovedRole = await prisma.outreachIdentity.create({
      data: {
        mailboxId: sharedMailbox.id,
        userId: null,
        identityType: "OFFICIAL_ROLE",
        fromName: "FocusRealm Founder Office",
        status: "PENDING",
      },
    });
    await expect(
      resolveAndValidateCampaignSender({
        user: empA,
        outreachIdentityId: unapprovedRole.id,
      })
    ).rejects.toThrow(/not approved/i);

    const approvedRole = await createOrApproveOutreachIdentity(
      { user: founder } as any,
      {
        mailboxId: sharedMailbox.id,
        identityType: "OFFICIAL_ROLE",
        fromName: "FocusRealm Founder Office",
      }
    );
    const resolvedRole = await resolveAndValidateCampaignSender({
      user: empA,
      outreachIdentityId: approvedRole.id,
    });
    expect(resolvedRole.fromName).toBe("FocusRealm Founder Office");
    expect(resolvedRole.fromEmail).toBe(sharedMailbox.email);
  });

  it("revalidates send-time authority using send.sentByUserId even when campaign.createdById differs", async () => {
    const resolved = await resolveAndValidateCampaignSender({
      user: empA,
      mailboxId: sharedMailbox.id,
      fromName: empA.name,
    });
    const template = await prisma.template.create({
      data: { name: "T5", subject: "Hello", bodyHtml: "<p>Hi</p>", bodyText: "Hi", createdById: founder.id },
    });
    const list = await prisma.contactList.create({
      data: { name: "L5", createdById: founder.id },
    });
    const contact = await prisma.contact.create({
      data: { email: `lead5-${Date.now()}@hotel.com`, firstName: "Lead5", createdById: founder.id },
    });
    // Campaign owned by founder, but Send initiated by empA whose access gets revoked
    const campaign = await prisma.campaign.create({
      data: {
        name: "Initiating User Check",
        status: "SENDING",
        templateId: template.id,
        contactListId: list.id,
        fromName: resolved.fromName,
        fromEmail: resolved.fromEmail,
        mailboxId: resolved.mailboxId,
        outreachIdentityId: resolved.outreachIdentityId,
        replyTo: resolved.replyTo,
        createdById: founder.id,
      },
    });
    const send = await prisma.send.create({
      data: {
        campaignId: campaign.id,
        mailboxId: resolved.mailboxId,
        sentByUserId: empA.id,
        contactId: contact.id,
        email: contact.email,
        subject: "Hello",
        html: "<p>Hi</p>",
        text: "Hi",
        messageId: `<msg5-${Date.now()}@focusrealm.org>`,
        status: "PENDING",
        stepIndex: 0,
        approvedAt: new Date(),
        scheduledFor: new Date(Date.now() - 1000),
      },
    });

    // Revoke empA's access while founder remains active
    await prisma.mailboxAccess.update({
      where: { mailboxId_userId: { mailboxId: sharedMailbox.id, userId: empA.id } },
      data: { status: "REVOKED", revokedById: founder.id, revokedAt: new Date() },
    });

    const outcome = await sendOneDetailed(campaign);
    expect(outcome).toBe("failed");
    expect(fakeTransport.sent.length).toBe(0);
    const updatedSend = await prisma.send.findUniqueOrThrow({ where: { id: send.id } });
    expect(updatedSend.status).toBe("CANCELLED");
  });

  it("allows Founder to edit PENDING_APPROVAL campaigns without silently approving and reassign ownership safely", async () => {
    const resolved = await resolveAndValidateCampaignSender({
      user: empA,
      mailboxId: sharedMailbox.id,
      fromName: empA.name,
    });
    const template = await prisma.template.create({
      data: { name: "T6", subject: "Hello", bodyHtml: "<p>Hi</p>", bodyText: "Hi", createdById: empA.id },
    });
    const list = await prisma.contactList.create({
      data: { name: "L6", createdById: empA.id },
    });
    const campaign = await prisma.campaign.create({
      data: {
        name: "Founder Governance Test",
        status: "PENDING_APPROVAL",
        templateId: template.id,
        contactListId: list.id,
        fromName: resolved.fromName,
        fromEmail: resolved.fromEmail,
        mailboxId: resolved.mailboxId,
        outreachIdentityId: resolved.outreachIdentityId,
        replyTo: resolved.replyTo,
        createdById: empA.id,
        approvalRequestedById: empA.id,
        approvalRequestedAt: new Date(),
      },
    });

    // PENDING_APPROVAL campaigns must be withdrawn before editing or reassigning (even for Founder)
    await expect(assertEditable(campaign.id, { role: "FOUNDER" })).rejects.toThrow(/Withdraw the approval request/i);
    await expect(assertEditable(campaign.id, { role: "EMPLOYEE" })).rejects.toThrow(/Withdraw the approval request/i);
    await expect(
      reassignCampaign(
        { user: founder, ip: "127.0.0.1", get: () => "vitest" } as any,
        campaign.id,
        {
          ownerUserId: founder.id,
          mailboxId: sharedMailbox.id,
          fromName: founder.name,
          reason: "Blocked while pending approval",
        }
      )
    ).rejects.toThrow(/Only draft campaigns can be reassigned/i);

    // After withdrawing back to DRAFT, Founder can reassign ownership with Founder's own identity and audit log
    await prisma.campaign.update({ where: { id: campaign.id }, data: { status: "DRAFT" } });
    await reassignCampaign(
      { user: founder, ip: "127.0.0.1", get: () => "vitest" } as any,
      campaign.id,
      {
        ownerUserId: founder.id,
        mailboxId: sharedMailbox.id,
        fromName: founder.name,
        reason: "Founder takeover for review",
      }
    );
    const updated = await prisma.campaign.findUniqueOrThrow({ where: { id: campaign.id } });
    expect(updated.createdById).toBe(founder.id);
    expect(updated.fromName).toBe(founder.name);
    expect(updated.status).toBe("DRAFT"); // Never silently approved
  });
});

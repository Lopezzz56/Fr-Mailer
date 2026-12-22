import { describe, it, expect, vi, beforeEach } from "vitest";
import prisma from "../db.js";
import { returnCampaignToDraft, saveRemainingAsDraft } from "./campaign-service.js";
import * as senderIdentity from "./sender-identity.js";

const mockReq = {
  user: {
    id: "user-1",
    email: "frank@focusrealm.org",
    name: "Frank",
    role: "FOUNDER_OFFICE",
    status: "ACTIVE",
  },
} as any;

describe("Campaign Draft Recovery (Return to Draft & Save Remaining as Draft)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("returnCampaignToDraft moves an APPROVED/PAUSED campaign with 0 sent emails back to DRAFT and clears unsent sends", async () => {
    vi.spyOn(prisma.campaign, "findUnique").mockResolvedValue({ id: "camp-1", status: "PAUSED" } as any);
    vi.spyOn(prisma.send, "count").mockResolvedValue(0);

    const deleteStatesSpy = vi.fn().mockResolvedValue({ count: 2 });
    const deleteSendsSpy = vi.fn().mockResolvedValue({ count: 2 });
    const updateManySpy = vi.fn().mockResolvedValue({ count: 1 });
    const auditSpy = vi.fn().mockResolvedValue({});

    vi.spyOn(prisma, "$transaction").mockImplementation((async (fn: any) => {
      return fn({
        campaignRecipientState: { deleteMany: deleteStatesSpy },
        send: { deleteMany: deleteSendsSpy },
        campaign: { updateMany: updateManySpy },
        auditLog: { create: auditSpy },
      });
    }) as any);

    await returnCampaignToDraft(mockReq, "camp-1");
    expect(deleteStatesSpy).toHaveBeenCalledWith({ where: { campaignId: "camp-1" } });
    expect(deleteSendsSpy).toHaveBeenCalledWith({ where: { campaignId: "camp-1" } });
    expect(updateManySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "camp-1", status: { in: ["APPROVED", "PAUSED"] } },
        data: expect.objectContaining({ status: "DRAFT", approvedAt: null }),
      })
    );
  });

  it("returnCampaignToDraft rejects when emails have already been sent", async () => {
    vi.spyOn(prisma.campaign, "findUnique").mockResolvedValue({ id: "camp-1", status: "PAUSED" } as any);
    vi.spyOn(prisma.send, "count").mockResolvedValue(5);

    await expect(returnCampaignToDraft(mockReq, "camp-1")).rejects.toThrow(/Save remaining as draft/);
  });

  it("saveRemainingAsDraft clones campaign config and excludes already-sent/replied/bounced/unsubscribed contacts", async () => {
    vi.spyOn(prisma.campaign, "findUnique").mockResolvedValue({
      id: "camp-1",
      name: "Outreach Batch 1",
      description: "Desc",
      outreachType: "CUSTOMER_OUTREACH",
      templateId: "tpl-1",
      fromName: "Frank",
      fromEmail: "frank@focusrealm.org",
      mailboxId: "mb-1",
      replyTo: null,
      sendRatePerMinute: 10,
      automationMode: "APPROVAL_REQUIRED",
      status: "PAUSED",
      contactList: {
        id: "list-1",
        name: "Hotels",
        description: null,
        isShared: true,
        members: [
          { contactId: "c-sent", contact: { id: "c-sent", email: "sent@h.com" } },
          { contactId: "c-rem-1", contact: { id: "c-rem-1", email: "rem1@h.com" } },
          { contactId: "c-rem-2", contact: { id: "c-rem-2", email: "rem2@h.com" } },
        ],
      },
      campaignTemplates: [{ templateId: "tpl-1", isFallback: true, priority: 0 }],
      rules: [],
      sequenceSteps: [{ stepIndex: 0, purpose: "Initial", delayDays: 0, delayBusinessDaysOnly: true, subjectMode: "CUSTOM", customSubject: null, templateId: "tpl-1", promptInstructions: null }],
      recipientOverrides: [
        { contactId: "c-sent", templateId: "tpl-1", customSubject: "S1", customBodyHtml: "<p>1</p>", customBodyText: "1", isCustom: true, reason: "Custom" },
        { contactId: "c-rem-1", templateId: "tpl-1", customSubject: "S2", customBodyHtml: "<p>2</p>", customBodyText: "2", isCustom: true, reason: "Custom" },
      ],
    } as any);

    vi.spyOn(prisma.send, "findMany").mockResolvedValue([{ email: "sent@h.com" }] as any);
    vi.spyOn(senderIdentity, "resolveAndValidateCampaignSender").mockResolvedValue({
      mailboxId: "mb-1",
      outreachIdentityId: "id-1",
      fromName: "Frank",
      fromEmail: "frank@focusrealm.org",
      replyTo: "frank@focusrealm.org",
      replyToApprovedById: null,
      replyToApprovedAt: null,
    });

    const createListSpy = vi.fn().mockResolvedValue({ id: "list-rem" });
    const createMembersSpy = vi.fn().mockResolvedValue({ count: 2 });
    const createCampaignSpy = vi.fn().mockResolvedValue({ id: "camp-rem" });
    const createOverridesSpy = vi.fn().mockResolvedValue({ count: 1 });

    vi.spyOn(prisma, "$transaction").mockImplementation((async (fn: any) => {
      return fn({
        contactList: { create: createListSpy },
        listMembership: { createMany: createMembersSpy },
        campaign: { create: createCampaignSpy },
        campaignTemplate: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
        campaignRule: { createMany: vi.fn() },
        campaignSequenceStep: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
        campaignRecipientOverride: { createMany: createOverridesSpy },
        auditLog: { create: vi.fn().mockResolvedValue({}) },
      });
    }) as any);

    const newId = await saveRemainingAsDraft(mockReq, "camp-1");
    expect(newId).toBe("camp-rem");
    expect(createMembersSpy).toHaveBeenCalledWith({
      data: [
        { contactListId: "list-rem", contactId: "c-rem-1" },
        { contactListId: "list-rem", contactId: "c-rem-2" },
      ],
      skipDuplicates: true,
    });
    expect(createOverridesSpy).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ campaignId: "camp-rem", contactId: "c-rem-1" }),
      ],
    });
  });
});

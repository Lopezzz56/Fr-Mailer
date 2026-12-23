import { describe, expect, it, beforeAll } from "vitest";
import type { Request } from "express";
import prisma from "../db.js";
import {
  applyScreeningDecisions,
  checkPreSendScreening,
  rescreenCampaignsForList,
  screenCampaignRecipients,
} from "./recipient-screening.js";
import { updateConversation } from "./conversation-service.js";

function reqFor(user: { id: string; name: string; email: string; role: "FOUNDER" | "FOUNDER_OFFICE" | "EMPLOYEE" }): Request {
  return {
    user: { ...user, status: "ACTIVE", canSendWithoutApproval: user.role !== "EMPLOYEE" },
    ip: "127.0.0.1",
    get: () => "vitest",
  } as unknown as Request;
}

describe("Stage 1 — Smart Recipient Screening (PostgreSQL Integration)", () => {
  let suffix: string;
  let founder: any;
  let empA: any;
  let empB: any;
  let template: any;
  let list: any;

  beforeAll(async () => {
    suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    founder = await prisma.user.create({
      data: { email: `s1-founder-${suffix}@focusrealm.org`, name: "Founder One", role: "FOUNDER", status: "ACTIVE" },
    });
    empA = await prisma.user.create({
      data: { email: `s1-empa-${suffix}@focusrealm.org`, name: "Emp A", role: "EMPLOYEE", status: "ACTIVE" },
    });
    empB = await prisma.user.create({
      data: { email: `s1-empb-${suffix}@focusrealm.org`, name: "Emp B", role: "EMPLOYEE", status: "ACTIVE" },
    });
    template = await prisma.template.create({
      data: {
        name: `S1 Template ${suffix}`,
        subject: "Hi {{firstName|there}}",
        bodyHtml: "<p>Hello</p>",
        scope: "ORGANIZATION",
        createdById: founder.id,
      },
    });
    list = await prisma.contactList.create({
      data: { name: `S1 List ${suffix}`, createdById: empA.id, isShared: true },
    });
  });

  async function addContact(email: string, firstName = "Test") {
    const c = await prisma.contact.create({ data: { email, firstName, createdById: empA.id } });
    await prisma.listMembership.create({ data: { contactId: c.id, contactListId: list.id } });
    return c;
  }

  async function createCampaign(ownerId: string, name: string, outreachType: any = "CUSTOMER_OUTREACH", status: any = "DRAFT") {
    return prisma.campaign.create({
      data: {
        name: `${name}-${suffix}-${Math.random().toString(36).slice(2, 5)}`,
        status,
        templateId: template.id,
        contactListId: list.id,
        fromName: "Test Sender",
        outreachType,
        createdById: ownerId,
      },
    });
  }

  it("screens org-wide history excluding current campaign, keeps invalid distinct, enforces hard blocks and meeting statuses", async () => {
    const cleanEmail = `clean-${suffix}@hotel.test`;
    const unsubEmail = `unsub-${suffix}@hotel.test`;
    const meetingBookedEmail = `booked-${suffix}@hotel.test`;
    const meetingHeldEmail = `held-${suffix}@hotel.test`;
    const meetingCancelledEmail = `cancelled-${suffix}@hotel.test`;
    const otherSeqEmail = `otherseq-${suffix}@hotel.test`;
    const pausedSeqEmail = `pausedseq-${suffix}@hotel.test`;
    const ownSeqEmail = `ownseq-${suffix}@hotel.test`;

    const cClean = await addContact(cleanEmail);
    const cUnsub = await addContact(unsubEmail);
    const cBooked = await addContact(meetingBookedEmail);
    const cHeld = await addContact(meetingHeldEmail);
    const cCancelled = await addContact(meetingCancelledEmail);
    const cOtherSeq = await addContact(otherSeqEmail);
    const cPausedSeq = await addContact(pausedSeqEmail);
    const cOwnSeq = await addContact(ownSeqEmail);
    await addContact(`bad-email-${suffix}`);

    await prisma.suppressionEntry.create({
      data: { email: unsubEmail, reason: "UNSUBSCRIBE", source: "test" },
    });

    const otherCampaign = await createCampaign(empB.id, "OtherSending", "CUSTOMER_OUTREACH", "SENDING");
    const pausedCampaign = await createCampaign(empB.id, "OtherPaused", "CUSTOMER_OUTREACH", "PAUSED");
    const ownOtherCampaign = await createCampaign(empA.id, "OwnSending", "PARTNERSHIPS", "SENDING");
    const targetCampaign = await createCampaign(empA.id, "Target", "CUSTOMER_OUTREACH", "DRAFT");

    const cvBooked = await prisma.conversation.create({
      data: {
        campaignId: otherCampaign.id,
        contactId: cBooked.id,
        recipientEmail: meetingBookedEmail,
        status: "INTERESTED",
        subject: "Meeting",
      },
    });
    const updatedConv = await updateConversation(cvBooked.id, {
      meetingAt: new Date("2026-12-30T10:00:00Z"),
      meetingStatus: "BOOKED",
      meetingNotes: "CEO wants live demo",
    });
    // meetingNotes saved to meetingNotes, NOT outcome
    expect(updatedConv.meetingNotes).toBe("CEO wants live demo");
    expect(updatedConv.outcome).toBeNull();

    await prisma.conversation.create({
      data: {
        campaignId: otherCampaign.id,
        contactId: cHeld.id,
        recipientEmail: meetingHeldEmail,
        status: "CLOSED",
        meetingStatus: "HELD",
        subject: "Held Meeting",
      },
    });
    await prisma.conversation.create({
      data: {
        campaignId: otherCampaign.id,
        contactId: cCancelled.id,
        recipientEmail: meetingCancelledEmail,
        status: "CLOSED",
        meetingStatus: "CANCELLED",
        subject: "Cancelled Meeting",
      },
    });

    await prisma.campaignRecipientState.create({
      data: { campaignId: otherCampaign.id, contactId: cOtherSeq.id, email: otherSeqEmail, state: "FOLLOW_UP_SCHEDULED" },
    });
    await prisma.campaignRecipientState.create({
      data: { campaignId: pausedCampaign.id, contactId: cPausedSeq.id, email: pausedSeqEmail, state: "FOLLOW_UP_SCHEDULED" },
    });
    await prisma.campaignRecipientState.create({
      data: { campaignId: ownOtherCampaign.id, contactId: cOwnSeq.id, email: ownSeqEmail, state: "FOLLOW_UP_SCHEDULED" },
    });

    const screened = await screenCampaignRecipients(targetCampaign.id);
    const byEmail = new Map(screened.rows.map((r) => [r.email.toLowerCase(), r]));

    expect(byEmail.get(cleanEmail)?.category).toBe("NEVER_CONTACTED");
    expect(byEmail.get(unsubEmail)?.category).toBe("UNSUBSCRIBED");
    expect(byEmail.get(unsubEmail)?.hardBlocked).toBe(true);
    expect(byEmail.get(`bad-email-${suffix}`)?.category).toBe("INVALID_EMAIL");
    expect(byEmail.get(meetingBookedEmail)?.category).toBe("MEETING_BOOKED");
    expect(byEmail.get(meetingBookedEmail)?.severity).toBe("BLOCK");
    expect(byEmail.get(meetingHeldEmail)?.category).toBe("MEETING_HELD");
    expect(byEmail.get(meetingHeldEmail)?.severity).toBe("WARN");
    expect(byEmail.get(meetingCancelledEmail)?.category).toBe("MEETING_CANCELLED");
    expect(byEmail.get(meetingCancelledEmail)?.severity).toBe("CLEAR");
    expect(byEmail.get(otherSeqEmail)?.category).toBe("OTHER_ACTIVE_SEQUENCE");
    expect(byEmail.get(otherSeqEmail)?.severity).toBe("BLOCK");
    // Manually paused campaign is NOT classified as active sequence
    expect(byEmail.get(pausedSeqEmail)?.category).toBe("NEVER_CONTACTED");
    // Own active sequence in another campaign is WARN
    expect(byEmail.get(ownSeqEmail)?.category).toBe("OWN_ACTIVE_SEQUENCE");
    expect(byEmail.get(ownSeqEmail)?.severity).toBe("WARN");

    // Employee cannot override a BLOCK
    await expect(
      applyScreeningDecisions(reqFor(empA), targetCampaign.id, {
        emails: [meetingBookedEmail],
        decision: "OVERRIDE",
        reason: "Trying as employee",
      })
    ).rejects.toMatchObject({ code: "SCREENING_OVERRIDE_FORBIDDEN" });

    // Founder override requires a written reason
    await expect(
      applyScreeningDecisions(reqFor(founder), targetCampaign.id, {
        emails: [meetingBookedEmail],
        decision: "OVERRIDE",
        reason: "",
      })
    ).rejects.toMatchObject({ code: "OVERRIDE_REASON_REQUIRED" });

    // Founder override cannot bypass HARD_BLOCK
    const hardTry = await applyScreeningDecisions(reqFor(founder), targetCampaign.id, {
      emails: [unsubEmail],
      decision: "OVERRIDE",
      reason: "Attempt hard block override",
    });
    expect(hardTry.skippedHardBlocked).toBe(1);
    expect(hardTry.updated).toBe(0);

    // Pre-send guard blocks meetingBookedEmail without override
    const blockedPre = await checkPreSendScreening({
      campaignId: targetCampaign.id,
      campaignOwnerId: empA.id,
      campaignPurpose: "CUSTOMER_OUTREACH",
      email: meetingBookedEmail,
    });
    expect(blockedPre.allowed).toBe(false);

    // Founder override succeeds and is audited + honored by pre-send guard
    const okOverride = await applyScreeningDecisions(reqFor(founder), targetCampaign.id, {
      emails: [meetingBookedEmail],
      decision: "OVERRIDE",
      reason: "Confirmed separate product intro",
    });
    expect(okOverride.updated).toBe(1);

    const auditEntry = await prisma.auditLog.findFirst({
      where: { action: "campaign.screening_override", entityId: targetCampaign.id },
    });
    expect(auditEntry).toBeTruthy();

    const allowedPre = await checkPreSendScreening({
      campaignId: targetCampaign.id,
      campaignOwnerId: empA.id,
      campaignPurpose: "CUSTOMER_OUTREACH",
      email: meetingBookedEmail,
    });
    expect(allowedPre.allowed).toBe(true);

    // Changing meeting date invalidates override (stale!) and pre-send guard blocks again
    await updateConversation(cvBooked.id, {
      meetingAt: new Date("2027-01-05T11:00:00Z"),
    });
    const reScreened = await screenCampaignRecipients(targetCampaign.id);
    expect(reScreened.rows.find((r) => r.email.toLowerCase() === meetingBookedEmail)?.stale).toBe(true);

    const stalePre = await checkPreSendScreening({
      campaignId: targetCampaign.id,
      campaignOwnerId: empA.id,
      campaignPurpose: "CUSTOMER_OUTREACH",
      email: meetingBookedEmail,
    });
    expect(stalePre.allowed).toBe(false);
    expect(cClean).toBeTruthy();
    expect(cUnsub).toBeTruthy();
  });

  it("refreshes screening when recipients are added/removed from a list and handles meeting transitions", async () => {
    const newEmail = `added-${suffix}@hotel.test`;
    const listCampaign = await createCampaign(empA.id, "ListSync", "CUSTOMER_OUTREACH", "DRAFT");

    // Add a new contact and trigger rescreenCampaignsForList
    const addedContact = await addContact(newEmail, "Newly Added");
    await rescreenCampaignsForList(list.id);

    const afterAdd = await screenCampaignRecipients(listCampaign.id);
    expect(afterAdd.rows.some((r) => r.email.toLowerCase() === newEmail)).toBe(true);

    // Book -> Cancel -> Held meeting transitions update screening properly
    const otherCamp = await createCampaign(empB.id, "MeetingCycle", "CUSTOMER_OUTREACH", "SENDING");
    const cv = await prisma.conversation.create({
      data: {
        campaignId: otherCamp.id,
        contactId: addedContact.id,
        recipientEmail: newEmail,
        status: "CLOSED",
        subject: "Intro",
      },
    });
    await updateConversation(cv.id, { meetingStatus: "BOOKED", meetingAt: new Date("2026-12-29T10:00:00Z"), meetingNotes: "Initial slot" });
    expect((await screenCampaignRecipients(listCampaign.id)).rows.find((r) => r.email.toLowerCase() === newEmail)?.category).toBe("MEETING_BOOKED");

    await updateConversation(cv.id, { meetingStatus: "CANCELLED", meetingNotes: "Rescheduling later" });
    const cancelledRow = (await screenCampaignRecipients(listCampaign.id)).rows.find((r) => r.email.toLowerCase() === newEmail);
    expect(cancelledRow?.category).toBe("MEETING_CANCELLED");
    expect(cancelledRow?.severity).toBe("CLEAR");

    await updateConversation(cv.id, { meetingStatus: "HELD", meetingNotes: "Call went well" });
    const heldRow = (await screenCampaignRecipients(listCampaign.id)).rows.find((r) => r.email.toLowerCase() === newEmail);
    expect(heldRow?.category).toBe("MEETING_HELD");
    expect(heldRow?.severity).toBe("WARN");

    const cvDb = await prisma.conversation.findUniqueOrThrow({ where: { id: cv.id } });
    expect(cvDb.meetingNotes).toBe("Call went well");
    expect(cvDb.outcome).toBeNull();

    // Remove the contact from the list and trigger rescreenCampaignsForList
    await prisma.listMembership.deleteMany({ where: { contactListId: list.id, contactId: addedContact.id } });
    await rescreenCampaignsForList(list.id);

    const afterRemove = await prisma.campaignRecipientScreening.findUnique({
      where: { campaignId_email: { campaignId: listCampaign.id, email: newEmail } },
    });
    expect(afterRemove).toBeNull();
  });
});

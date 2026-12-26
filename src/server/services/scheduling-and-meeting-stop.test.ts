import { describe, it, expect, vi, beforeEach } from "vitest";
import prisma from "../db.js";
import { buildApprovedSequenceSnapshot, updateSnapshotScheduleConfig } from "./sequence-snapshot.js";
import { isMeetingBooked } from "./conversation-service.js";
import { sendOne } from "./send-worker.js";
import { setTransport } from "./mailer.js";
import { storedAttachments } from "./template-storage.js";
import * as mailboxSvc from "./personal-mailbox.js";
import * as identitySvc from "./sender-identity.js";
import * as inboxMonitor from "./inbox-monitor.js";
import * as screeningSvc from "./recipient-screening.js";

function makeFakeTransport() {
  const sent: unknown[] = [];
  return {
    sent,
    async send(msg: unknown) {
      sent.push(msg);
      return { accepted: ["lead@hotel.com"], rejected: [], response: "250 OK" };
    },
    async verify() {},
  };
}

describe("PR #6 — Schedule Snapshot Sync & Meeting-Booked Dispatch Boundary (Unit)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("updateSnapshotScheduleConfig preserves approved steps, approvalHash, and approvedAt while updating scheduleConfig", () => {
    const initialSchedule = {
      timezone: "Asia/Kolkata",
      initialSendAt: null,
      endDate: null,
      steps: [{ stepIndex: 1, delayDays: 3, delayBusinessDaysOnly: true, preferredTime: "10:00", allowedDays: [1, 2, 3, 4, 5] }],
    };
    const snapshot = buildApprovedSequenceSnapshot({
      approvalHash: "hash-abc",
      approvedAt: new Date("2026-12-20T09:00:00.000Z"),
      scheduleConfig: initialSchedule,
      sequenceSteps: [
        {
          stepIndex: 0,
          purpose: "Initial",
          delayDays: 0,
          delayBusinessDaysOnly: true,
          subjectMode: "STANDALONE",
          customSubject: null,
          templateId: "tpl-0",
          template: {
            id: "tpl-0",
            name: "Main",
            version: 2,
            subject: "Approved Subject",
            bodyHtml: "<p>Approved HTML</p>",
            bodyText: "Approved Text",
            attachments: [],
          },
        },
      ],
      storedAttachmentsFn: storedAttachments,
    });

    const newSchedule = {
      timezone: "America/New_York",
      initialSendAt: "2026-12-28T15:00:00.000Z",
      endDate: "2027-01-15",
      steps: [{ stepIndex: 1, delayDays: 2, delayBusinessDaysOnly: false, preferredTime: "14:00", allowedDays: [1, 3, 5] }],
    };

    const updated = updateSnapshotScheduleConfig(snapshot, newSchedule);
    expect(updated).not.toBeNull();
    expect(updated!.approvalHash).toBe("hash-abc");
    expect(updated!.approvedAt).toBe("2026-12-20T09:00:00.000Z");
    expect(updated!.steps).toEqual(snapshot.steps);
    expect(updated!.scheduleConfig).toEqual(newSchedule);
    // Original object not mutated
    expect(snapshot.scheduleConfig?.timezone).toBe("Asia/Kolkata");
  });

  it("isMeetingBooked classifies booked, held, scheduled, and cancelled states accurately", () => {
    expect(isMeetingBooked(null)).toBe(false);
    expect(isMeetingBooked({ status: "NEEDS_REPLY", meetingStatus: null, meetingAt: null })).toBe(false);
    expect(isMeetingBooked({ status: "MEETING_SCHEDULED", meetingStatus: null, meetingAt: null })).toBe(true);
    expect(isMeetingBooked({ status: "INTERESTED", meetingStatus: "BOOKED", meetingAt: null })).toBe(true);
    expect(isMeetingBooked({ status: "INTERESTED", meetingStatus: "HELD", meetingAt: null })).toBe(true);
    expect(isMeetingBooked({ status: "NEETING_COORDINATION", meetingStatus: null, meetingAt: new Date() })).toBe(true);
    expect(isMeetingBooked({ status: "MEETING_SCHEDULED", meetingStatus: "CANCELLED", meetingAt: new Date() })).toBe(false);
  });

  it("aborts SMTP dispatch for a CLAIMED follow-up if a meeting is booked right before handoff", async () => {
    const fakeTransport = makeFakeTransport();
    setTransport(fakeTransport as any);

    vi.spyOn(mailboxSvc, "getMailboxCredentials").mockResolvedValue({
      accountId: "mb-1",
      email: "sender@focusrealm.org",
      name: "Sender",
      smtpHost: "smtp.test",
      smtpPort: 587,
      smtpSecure: false,
      smtpUser: "sender@focusrealm.org",
      smtpPass: "pass",
      dailyLimit: 300,
      ratePerMinute: 10,
      userId: "u-1",
    } as any);
    vi.spyOn(identitySvc, "revalidateSendAuthority").mockResolvedValue({
      ok: true,
      snapshot: {
        fromNameSnapshot: "Sender",
        fromEmailSnapshot: "sender@focusrealm.org",
        replyToSnapshot: "sender@focusrealm.org",
        sentByUserId: "u-1",
        mailboxId: "mb-1",
        outreachIdentityId: null,
        outreachIdentityTypeSnapshot: "PERSONAL",
        smtpAuthUserSnapshot: "sender@focusrealm.org",
      },
    } as any);
    vi.spyOn(inboxMonitor, "isInboxMonitoringSafe").mockResolvedValue({ safe: true } as any);
    vi.spyOn(screeningSvc, "checkPreSendScreening").mockResolvedValue({ allowed: true } as any);
    vi.spyOn(screeningSvc, "checkPreSendScreeningWithClient").mockResolvedValue({ allowed: true } as any);
    vi.spyOn(prisma, "$transaction").mockImplementation(async (arg: any) =>
      typeof arg === "function" ? arg(prisma) : Promise.all(arg)
    );
    vi.spyOn(prisma, "$executeRaw").mockResolvedValue(1 as any);

    const claimedSend = {
      id: "s-race-fu1",
      campaignId: "camp-race",
      contactId: "c-1",
      email: "lead@hotel.com",
      subject: "Re: Intro",
      html: "<p>FU1</p>",
      text: "FU1",
      messageId: "<s-race-fu1@focusrealm.org>",
      status: "CLAIMED",
      attempts: 1,
      stepIndex: 1,
      attachments: [],
      inReplyToId: "<s-0@focusrealm.org>",
      sentByUserId: "u-1",
      mailboxId: "mb-1",
      outreachIdentityId: null,
    };

    vi.spyOn(prisma, "$queryRaw").mockResolvedValue([claimedSend] as any);
    vi.spyOn(prisma.campaign, "findUnique").mockResolvedValue({
      status: "SENDING",
      scheduleConfig: null,
      approvedSequenceSnapshot: null,
      automationMode: "AUTOMATIC",
    } as any);
    vi.spyOn(prisma.suppressionEntry, "findUnique").mockResolvedValue(null);
    vi.spyOn(prisma.campaignRecipientScreening, "findUnique").mockResolvedValue(null);
    vi.spyOn(prisma.contact, "findUnique").mockResolvedValue({
      emailVerificationStatus: "VALID",
      emailVerificationReason: null,
    } as any);
    vi.spyOn(prisma.send, "findFirst").mockResolvedValue(null);
    vi.spyOn(prisma.campaignRecipientState, "findUnique").mockResolvedValue({
      state: "FOLLOW_UP_SCHEDULED",
    } as any);

    // Simulate race: conversation check during pre-check (call 1) returns null,
    // then immediately before SMTP dispatch (call 2) a meeting has been booked!
    vi.spyOn(prisma.conversation, "findUnique")
      .mockResolvedValueOnce(null as any)
      .mockResolvedValueOnce({
        status: "MEETING_SCHEDULED",
        meetingStatus: "BOOKED",
        meetingAt: new Date("2026-12-30T10:00:00.000Z"),
      } as any);

    vi.spyOn(prisma.send, "findUnique").mockResolvedValue({
      status: "CLAIMED",
      attempts: 1,
    } as any);

    const updateManySend = vi.spyOn(prisma.send, "updateMany").mockResolvedValue({ count: 1 } as any);
    const updateManyState = vi.spyOn(prisma.campaignRecipientState, "updateMany").mockResolvedValue({ count: 1 } as any);

    const outcome = await sendOne({
      id: "camp-race",
      fromName: "Sender",
      fromEmail: "sender@focusrealm.org",
      replyTo: null,
      mailboxId: "mb-1",
      createdById: "u-1",
    });

    expect(outcome).toBe(true);
    expect(fakeTransport.sent).toHaveLength(0);
    expect(updateManySend).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "s-race-fu1", status: "CLAIMED", attempts: 1 }),
        data: expect.objectContaining({ status: "CANCELLED", skipReason: "Meeting booked — follow-up stopped" }),
      })
    );
    expect(updateManyState).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ campaignId: "camp-race", email: "lead@hotel.com" }),
        data: expect.objectContaining({ state: "CANCELLED" }),
      })
    );
  });
});

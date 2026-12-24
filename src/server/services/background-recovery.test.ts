import { describe, it, expect, vi, beforeEach } from "vitest";
import prisma from "../db.js";
import * as sendWorker from "./send-worker.js";
import * as inboxMonitor from "./inbox-monitor.js";
import * as sequenceService from "./sequence-service.js";
import { runSenderCycle } from "./background.js";

describe("runSenderCycle — leased follow-up recovery wiring", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(sendWorker, "recoverInterruptedSends").mockResolvedValue(0);
    vi.spyOn(inboxMonitor, "anyInboxDue").mockResolvedValue(false);
    vi.spyOn(sendWorker.SendWorker.prototype, "runFor").mockResolvedValue({
      handled: 0,
      totalSent: 0,
      stoppedBecause: "idle",
      mailboxes: [],
    });
  });

  it("invokes recoverUnscheduledFollowUps(50) when the sender lease is acquired", async () => {
    vi.spyOn(sendWorker, "acquireLease").mockResolvedValue("lease-owner-1");
    vi.spyOn(sendWorker, "releaseLease").mockResolvedValue(undefined);
    const recoverSpy = vi.spyOn(sequenceService, "recoverUnscheduledFollowUps").mockResolvedValue({
      scanned: 2,
      recovered: 2,
      failed: 0,
      errors: [],
    });

    const res = await runSenderCycle(1000);
    expect(res.ran).toBe(true);
    expect(res.followUpsRecovered).toBe(2);
    expect(recoverSpy).toHaveBeenCalledTimes(1);
    expect(recoverSpy).toHaveBeenCalledWith(50);
  });

  it("does NOT invoke recoverUnscheduledFollowUps when the sender lease is not acquired", async () => {
    vi.spyOn(sendWorker, "acquireLease").mockResolvedValue(null);
    const recoverSpy = vi.spyOn(sequenceService, "recoverUnscheduledFollowUps");

    const res = await runSenderCycle(1000);
    expect(res.ran).toBe(false);
    expect(recoverSpy).not.toHaveBeenCalled();
  });

  it("logs a warning and continues normal tick processing if recovery throws", async () => {
    vi.spyOn(sendWorker, "acquireLease").mockResolvedValue("lease-owner-2");
    vi.spyOn(sendWorker, "releaseLease").mockResolvedValue(undefined);
    vi.spyOn(sequenceService, "recoverUnscheduledFollowUps").mockRejectedValue(new Error("transient DB error"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const res = await runSenderCycle(1000);
    expect(res.ran).toBe(true);
    expect(res.followUpsRecovered).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("follow-up recovery failed"),
      expect.stringContaining("transient DB error")
    );
  });

  it("hasQueuedWork returns true when no PENDING sends exist but recovery work exists", async () => {
    vi.spyOn(prisma.send, "findFirst")
      .mockResolvedValueOnce(null) // no PENDING sends
      .mockResolvedValueOnce({ id: "sent-needs-recovery" } as any); // unscheduled SENT row

    const queued = await sendWorker.hasQueuedWork();
    expect(queued).toBe(true);
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";
import prisma from "../db.js";
import {
  clearDomainVerificationCache,
  enqueueContactVerification,
  getContactVerificationSummary,
  isDisposableDomain,
  isValidEmailSyntax,
  isVerificationStale,
  verifyContactsAndCache,
  verifyEmails,
  type DnsResolver,
} from "./email-verification.js";

function makeResolver(handlers: {
  mx?: Record<string, Array<{ exchange: string; priority: number }> | Error>;
  a4?: Record<string, string[] | Error>;
  a6?: Record<string, string[] | Error>;
}): DnsResolver {
  const errNotFound = () => Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  return {
    resolveMx: async (domain) => {
      const entry = handlers.mx?.[domain];
      if (entry instanceof Error) throw entry;
      if (entry) return entry;
      throw errNotFound();
    },
    resolve4: async (domain) => {
      const entry = handlers.a4?.[domain];
      if (entry instanceof Error) throw entry;
      if (entry) return entry;
      throw errNotFound();
    },
    resolve6: async (domain) => {
      const entry = handlers.a6?.[domain];
      if (entry instanceof Error) throw entry;
      if (entry) return entry;
      throw errNotFound();
    },
  };
}

describe("Free Self-Hosted Email Validation & Verification", () => {
  beforeEach(() => {
    clearDomainVerificationCache();
    vi.clearAllMocks();
  });

  it("validates email syntax strictly", () => {
    expect(isValidEmailSyntax("gm@tajhotels.com")).toBe(true);
    expect(isValidEmailSyntax("first.last+tag@sub.hotel.co.in")).toBe(true);
    expect(isValidEmailSyntax("not-an-email")).toBe(false);
    expect(isValidEmailSyntax("bad..dots@hotel.com")).toBe(false);
    expect(isValidEmailSyntax("user@localhost")).toBe(false);
    expect(isValidEmailSyntax("user name@hotel.com")).toBe(false);
    expect(isValidEmailSyntax("user@hotel.123")).toBe(false);
  });

  it("detects disposable domains using the open-source list", () => {
    expect(isDisposableDomain("mailinator.com")).toBe(true);
    expect(isDisposableDomain("sub.mailinator.com")).toBe(true);
    expect(isDisposableDomain("focusrealm.org")).toBe(false);
  });

  it("classifies malformed, missing MX, valid, disposable, hard-bounced, and unknown addresses in a bulk batch", async () => {
    const resolver = makeResolver({
      mx: {
        "validhotel.com": [{ exchange: "mx1.validhotel.com", priority: 10 }],
        "nullmx.com": [{ exchange: ".", priority: 0 }],
        "timeout.com": Object.assign(new Error("ETIMEOUT"), { code: "ETIMEOUT" }),
      },
      a4: {
        "aonly.com": ["192.0.2.1"],
      },
    });

    const results = await verifyEmails(
      [
        "bad-email",
        "no-mx@nonexistent.invalid",
        "nullmx@nullmx.com",
        "gm@validhotel.com",
        "owner@aonly.com",
        "throwaway@mailinator.com",
        "bounced@validhotel.com",
        "slow@timeout.com",
      ],
      {
        resolver,
        useCache: false,
        hardBouncedEmails: new Set(["bounced@validhotel.com"]),
        suppressedReasons: new Map([["bounced@validhotel.com", "HARD_BOUNCE"]]),
      }
    );

    expect(results.get("bad-email")?.status).toBe("INVALID");
    expect(results.get("no-mx@nonexistent.invalid")?.status).toBe("INVALID");
    expect(results.get("nullmx@nullmx.com")?.status).toBe("INVALID");
    expect(results.get("gm@validhotel.com")?.status).toBe("VALID");
    expect(results.get("owner@aonly.com")?.status).toBe("VALID");
    expect(results.get("throwaway@mailinator.com")?.status).toBe("RISKY");
    expect(results.get("bounced@validhotel.com")?.status).toBe("INVALID");
    expect(results.get("bounced@validhotel.com")?.reason).toMatch(/hard bounce/i);
    expect(results.get("slow@timeout.com")?.status).toBe("UNKNOWN");
  });

  it("identifies stale verification timestamps for rechecking", () => {
    const now = new Date("2026-12-17T08:00:00.000Z");
    const fresh = new Date("2026-12-10T08:00:00.000Z");
    const stale = new Date("2026-11-01T08:00:00.000Z");

    expect(isVerificationStale(null, now)).toBe(true);
    expect(isVerificationStale(fresh, now)).toBe(false);
    expect(isVerificationStale(stale, now)).toBe(true);
  });

  it("guards cached writes by (id, email) so stale async results cannot overwrite a newly edited email", async () => {
    vi.spyOn(prisma.suppressionEntry, "findMany").mockResolvedValue([]);
    vi.spyOn(prisma.send, "findMany").mockResolvedValue([]);
    const updateManySpy = vi.spyOn(prisma.contact, "updateMany").mockResolvedValue({ count: 0 });

    const resolver = makeResolver({
      mx: { "oldhotel.com": [{ exchange: "mx.oldhotel.com", priority: 10 }] },
    });

    await verifyContactsAndCache(
      [{ id: "c-1", email: "old@oldhotel.com", emailVerificationStatus: null, emailVerifiedAt: null }],
      { resolver }
    );

    expect(updateManySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "c-1", email: "old@oldhotel.com" },
        data: expect.objectContaining({ emailVerificationStatus: "VALID" }),
      })
    );
  });

  it("enqueues background verification only for unverified/stale contacts and ignores DNS failures safely", async () => {
    vi.spyOn(prisma.suppressionEntry, "findMany").mockResolvedValue([]);
    vi.spyOn(prisma.send, "findMany").mockResolvedValue([]);
    const updateManySpy = vi.spyOn(prisma.contact, "updateMany").mockResolvedValue({ count: 1 });

    const failingResolver = makeResolver({
      mx: { "broken.test": Object.assign(new Error("EAI_AGAIN"), { code: "EAI_AGAIN" }) },
      a4: { "broken.test": Object.assign(new Error("EAI_AGAIN"), { code: "EAI_AGAIN" }) },
      a6: { "broken.test": Object.assign(new Error("EAI_AGAIN"), { code: "EAI_AGAIN" }) },
    });

    const freshDate = new Date();
    const queued = enqueueContactVerification(
      [
        { id: "c-fresh", email: "fresh@validhotel.com", emailVerificationStatus: "VALID", emailVerifiedAt: freshDate },
        { id: "c-pending", email: "pending@broken.test", emailVerificationStatus: null, emailVerifiedAt: null },
      ],
      { resolver: failingResolver }
    );

    expect(queued).toBe(1);
    await new Promise((r) => setTimeout(r, 30));

    expect(updateManySpy).toHaveBeenCalledTimes(1);
    expect(updateManySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "c-pending", email: "pending@broken.test" },
        data: expect.objectContaining({ emailVerificationStatus: "UNKNOWN" }),
      })
    );
  });

  it("aggregates contact verification summary counts including pending", async () => {
    vi.spyOn(prisma.contact, "groupBy").mockResolvedValue([
      { emailVerificationStatus: "VALID", _count: { _all: 12 } },
      { emailVerificationStatus: "INVALID", _count: { _all: 2 } },
      { emailVerificationStatus: "RISKY", _count: { _all: 1 } },
      { emailVerificationStatus: "UNKNOWN", _count: { _all: 3 } },
      { emailVerificationStatus: null, _count: { _all: 4 } },
    ] as any);

    const summary = await getContactVerificationSummary("list-1");
    expect(summary).toEqual({
      total: 22,
      valid: 12,
      invalid: 2,
      risky: 1,
      unknown: 3,
      pending: 4,
    });
  });
});

import dns from "node:dns/promises";
import { createRequire } from "node:module";
import { waitUntil } from "@vercel/functions";
import prisma from "../db.js";
import type { EmailVerificationStatus } from "../../shared/types.js";

const require = createRequire(import.meta.url);
const disposableList: string[] = require("disposable-email-domains");
const DISPOSABLE_DOMAINS = new Set<string>(disposableList.map((d) => d.toLowerCase()));

export const VERIFICATION_STALE_MS = 30 * 86_400_000; // 30 days
const DOMAIN_CACHE_TTL_MS = 60 * 60_000; // 1 hour
const DNS_TIMEOUT_MS = 4_000;

export interface DnsResolver {
  resolveMx: (domain: string) => Promise<Array<{ exchange: string; priority: number }>>;
  resolve4: (domain: string) => Promise<string[]>;
  resolve6: (domain: string) => Promise<string[]>;
}

const defaultDnsResolver: DnsResolver = {
  resolveMx: (domain) => dns.resolveMx(domain),
  resolve4: (domain) => dns.resolve4(domain),
  resolve6: (domain) => dns.resolve6(domain),
};

export interface EmailVerificationResult {
  email: string;
  status: EmailVerificationStatus;
  reason: string;
  verifiedAt: Date;
}

type DomainCheckResult = {
  state: "MX_OK" | "NO_MAIL" | "UNKNOWN";
  reason: string;
  expiresAt: number;
};

const domainCache = new Map<string, DomainCheckResult>();

export function clearDomainVerificationCache(): void {
  domainCache.clear();
}

export function isVerificationStale(verifiedAt: Date | string | null | undefined, now = new Date()): boolean {
  if (!verifiedAt) return true;
  const ts = verifiedAt instanceof Date ? verifiedAt.getTime() : new Date(verifiedAt).getTime();
  if (Number.isNaN(ts)) return true;
  return now.getTime() - ts > VERIFICATION_STALE_MS;
}

export function isValidEmailSyntax(email: string): boolean {
  const trimmed = email.trim();
  if (!trimmed || trimmed.length > 254 || /\s/.test(trimmed)) return false;
  const atIdx = trimmed.lastIndexOf("@");
  if (atIdx <= 0 || atIdx === trimmed.length - 1) return false;
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1).toLowerCase();
  if (local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  if (!/^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)) return false;
  if (domain.length > 253 || domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1]!;
  if (tld.length < 2 || !/^[a-z]{2,}$/.test(tld)) return false;
  return labels.every((l) => l.length >= 1 && l.length <= 63 && /^[a-z0-9-]+$/.test(l) && !l.startsWith("-") && !l.endsWith("-"));
}

export function isDisposableDomain(domain: string): boolean {
  const parts = domain.toLowerCase().trim().split(".");
  for (let i = 0; i <= parts.length - 2; i++) {
    const candidate = parts.slice(i).join(".");
    if (DISPOSABLE_DOMAINS.has(candidate)) return true;
  }
  return false;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  return Promise.race([
    promise.finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("DNS timeout"), { code: "ETIMEOUT" })), ms);
    }),
  ]);
}

function isNotFoundDnsError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === "ENOTFOUND" || code === "ENODATA" || code === "NXDOMAIN";
}

export async function checkDomainMailCapability(
  domain: string,
  resolver: DnsResolver = defaultDnsResolver,
  useCache = true
): Promise<{ state: "MX_OK" | "NO_MAIL" | "UNKNOWN"; reason: string }> {
  const normalized = domain.toLowerCase().trim();
  if (useCache) {
    const cached = domainCache.get(normalized);
    if (cached && cached.expiresAt > Date.now()) {
      return { state: cached.state, reason: cached.reason };
    }
  }

  let result: { state: "MX_OK" | "NO_MAIL" | "UNKNOWN"; reason: string };
  try {
    const mx = await withTimeout(resolver.resolveMx(normalized), DNS_TIMEOUT_MS);
    const validMx = mx.filter((r) => r.exchange && r.exchange.trim() !== "" && r.exchange.trim() !== ".");
    if (validMx.length > 0) {
      result = { state: "MX_OK", reason: "Syntax, domain, and MX verified" };
    } else {
      result = { state: "NO_MAIL", reason: "Domain publishes a null MX record (does not accept mail)" };
    }
  } catch (err) {
    if (isNotFoundDnsError(err)) {
      // RFC 5321 fallback: check A/AAAA if no MX record exists
      const [a4, a6] = await Promise.allSettled([
        withTimeout(resolver.resolve4(normalized), DNS_TIMEOUT_MS),
        withTimeout(resolver.resolve6(normalized), DNS_TIMEOUT_MS),
      ]);
      const hasA =
        (a4.status === "fulfilled" && a4.value.length > 0) ||
        (a6.status === "fulfilled" && a6.value.length > 0);
      if (hasA) {
        result = { state: "MX_OK", reason: "Syntax and domain A/AAAA record verified (no explicit MX)" };
      } else {
        const bothNotFound =
          (a4.status === "rejected" && isNotFoundDnsError(a4.reason)) &&
          (a6.status === "rejected" && isNotFoundDnsError(a6.reason));
        result = bothNotFound
          ? { state: "NO_MAIL", reason: "Domain has no mail-capable DNS/MX records" }
          : { state: "UNKNOWN", reason: "Domain DNS lookup was inconclusive" };
      }
    } else {
      result = { state: "UNKNOWN", reason: "DNS lookup timed out or was inconclusive" };
    }
  }

  if (useCache) {
    domainCache.set(normalized, { ...result, expiresAt: Date.now() + DOMAIN_CACHE_TTL_MS });
  }
  return result;
}

export async function verifyEmails(
  emails: string[],
  options?: {
    resolver?: DnsResolver;
    useCache?: boolean;
    hardBouncedEmails?: Set<string>;
    suppressedReasons?: Map<string, string>;
  }
): Promise<Map<string, EmailVerificationResult>> {
  const unique = Array.from(new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean)));
  const results = new Map<string, EmailVerificationResult>();
  if (unique.length === 0) return results;

  const now = new Date();
  let hardBounced = options?.hardBouncedEmails;
  let suppressed = options?.suppressedReasons;

  if (!hardBounced || !suppressed) {
    const [suppRows, bounceSends] = await Promise.all([
      prisma.suppressionEntry.findMany({
        where: { email: { in: unique } },
        select: { email: true, reason: true, expiresAt: true },
      }),
      prisma.send.findMany({
        where: {
          email: { in: unique },
          bouncedAt: { not: null },
        },
        select: { email: true },
        distinct: ["email"],
      }),
    ]);
    hardBounced = new Set<string>(bounceSends.map((b) => b.email.toLowerCase()));
    suppressed = new Map<string, string>();
    for (const s of suppRows) {
      if (s.expiresAt && s.expiresAt <= now) continue;
      const eLower = s.email.toLowerCase();
      suppressed.set(eLower, s.reason);
      if (s.reason === "HARD_BOUNCE") {
        hardBounced.add(eLower);
      }
    }
  }

  const domainsToCheck = new Set<string>();
  const prelim = new Map<string, { domain: string } | EmailVerificationResult>();

  for (const email of unique) {
    if (!isValidEmailSyntax(email)) {
      prelim.set(email, { email, status: "INVALID", reason: "Malformed email address", verifiedAt: now });
      continue;
    }
    if (hardBounced.has(email)) {
      prelim.set(email, { email, status: "INVALID", reason: "Previous hard bounce", verifiedAt: now });
      continue;
    }
    const domain = email.split("@")[1]!.toLowerCase();
    if (isDisposableDomain(domain)) {
      prelim.set(email, { email, status: "RISKY", reason: "Disposable email domain", verifiedAt: now });
      continue;
    }
    if (suppressed.has(email)) {
      prelim.set(email, {
        email,
        status: "RISKY",
        reason: `Suppressed (${suppressed.get(email)})`,
        verifiedAt: now,
      });
      continue;
    }
    domainsToCheck.add(domain);
    prelim.set(email, { domain });
  }

  // Resolve unique domains with bounded concurrency (12)
  const domainResults = new Map<string, { state: "MX_OK" | "NO_MAIL" | "UNKNOWN"; reason: string }>();
  const domainList = Array.from(domainsToCheck);
  const CONCURRENCY = 12;
  for (let i = 0; i < domainList.length; i += CONCURRENCY) {
    const chunk = domainList.slice(i, i + CONCURRENCY);
    const settled = await Promise.all(
      chunk.map(async (d) => [d, await checkDomainMailCapability(d, options?.resolver, options?.useCache ?? true)] as const)
    );
    for (const [d, res] of settled) {
      domainResults.set(d, res);
    }
  }

  for (const email of unique) {
    const entry = prelim.get(email)!;
    if ("status" in entry) {
      results.set(email, entry);
      continue;
    }
    const dRes = domainResults.get(entry.domain) ?? { state: "UNKNOWN" as const, reason: "DNS lookup was inconclusive" };
    const status: EmailVerificationStatus =
      dRes.state === "MX_OK" ? "VALID" : dRes.state === "NO_MAIL" ? "INVALID" : "UNKNOWN";
    results.set(email, { email, status, reason: dRes.reason, verifiedAt: now });
  }

  return results;
}

export async function verifyContactsAndCache(
  contacts: Array<{ id: string; email: string; emailVerifiedAt?: Date | null; emailVerificationStatus?: EmailVerificationStatus | null }>,
  options?: { force?: boolean; resolver?: DnsResolver }
): Promise<Map<string, EmailVerificationResult>> {
  const now = new Date();
  const toVerify = options?.force
    ? contacts
    : contacts.filter((c) => !c.emailVerificationStatus || isVerificationStale(c.emailVerifiedAt, now));

  const resultByEmail = new Map<string, EmailVerificationResult>();
  if (toVerify.length === 0) return resultByEmail;

  const verified = await verifyEmails(
    toVerify.map((c) => c.email),
    { resolver: options?.resolver }
  );

  // Persist results in batches, guarded by current (id, email) so stale async results
  // can never overwrite a newer email address edited while verification was in flight.
  const UPDATE_CONCURRENCY = 20;
  for (let i = 0; i < toVerify.length; i += UPDATE_CONCURRENCY) {
    const chunk = toVerify.slice(i, i + UPDATE_CONCURRENCY);
    await Promise.all(
      chunk.map((c) => {
        const res = verified.get(c.email.toLowerCase());
        if (!res) return Promise.resolve();
        resultByEmail.set(c.email.toLowerCase(), res);
        return prisma.contact.updateMany({
          where: { id: c.id, email: c.email },
          data: {
            emailVerificationStatus: res.status,
            emailVerificationReason: res.reason,
            emailVerifiedAt: res.verifiedAt,
          },
        });
      })
    );
  }

  return resultByEmail;
}

const inFlightContactKeys = new Set<string>();

/**
 * Schedules non-blocking background email verification for new, unverified, or stale contacts.
 * Deduplicates in-flight (contactId, email) pairs and never throws.
 */
export function enqueueContactVerification(
  contacts: Array<{ id: string; email: string; emailVerifiedAt?: Date | null; emailVerificationStatus?: EmailVerificationStatus | null }>,
  options?: { force?: boolean; resolver?: DnsResolver }
): number {
  const now = new Date();
  const eligible = contacts.filter((c) => {
    const key = `${c.id}:${c.email.toLowerCase()}`;
    if (inFlightContactKeys.has(key)) return false;
    if (!options?.force && c.emailVerificationStatus && !isVerificationStale(c.emailVerifiedAt, now)) {
      return false;
    }
    return true;
  });

  if (eligible.length === 0) return 0;

  for (const c of eligible) {
    inFlightContactKeys.add(`${c.id}:${c.email.toLowerCase()}`);
  }

  const job = verifyContactsAndCache(eligible, options)
    .catch((err) => {
      console.warn("[email-verification] Background verification failed:", err instanceof Error ? err.message : err);
    })
    .finally(() => {
      for (const c of eligible) {
        inFlightContactKeys.delete(`${c.id}:${c.email.toLowerCase()}`);
      }
    });

  try {
    waitUntil(job);
  } catch {
    // Non-Vercel / local Node runtime: job runs in-process
  }

  return eligible.length;
}

export interface VerificationSummaryCounts {
  total: number;
  valid: number;
  invalid: number;
  risky: number;
  unknown: number;
  pending: number;
}

export async function getContactVerificationSummary(listId?: string): Promise<VerificationSummaryCounts> {
  const where = listId ? { memberships: { some: { contactListId: listId } } } : {};
  const rows = await prisma.contact.groupBy({
    by: ["emailVerificationStatus"],
    where,
    _count: { _all: true },
  });

  const summary: VerificationSummaryCounts = {
    total: 0,
    valid: 0,
    invalid: 0,
    risky: 0,
    unknown: 0,
    pending: 0,
  };

  for (const row of rows) {
    const count = row._count._all;
    summary.total += count;
    if (row.emailVerificationStatus === "VALID") summary.valid += count;
    else if (row.emailVerificationStatus === "INVALID") summary.invalid += count;
    else if (row.emailVerificationStatus === "RISKY") summary.risky += count;
    else if (row.emailVerificationStatus === "UNKNOWN") summary.unknown += count;
    else summary.pending += count;
  }

  return summary;
}

import prisma from "../db.js";
import type {
  CampaignStatus,
  DailyTeamActivityPointDto,
  FounderOfficeApprovalItemDto,
  FounderOfficeFunnelDto,
  FounderOfficeGroupedExceptionDto,
  FounderOfficeQueueDto,
  FounderOfficeQueueFilterQuery,
  FounderOfficeReplyQueueItemDto,
  FounderOfficeTeamRowDto,
  UserRole,
} from "../../shared/types.js";

const ACTIVE_CAMPAIGN_STATUSES: CampaignStatus[] = ["SENDING", "PAUSED", "APPROVED"];

export function buildFounderOfficeFunnel(input: {
  assigned: number;
  uniqueReached: number;
  uniqueReplies: number;
  positiveOutcomes: number;
}): FounderOfficeFunnelDto {
  const { assigned, uniqueReached, uniqueReplies, positiveOutcomes } = input;
  return {
    assigned,
    uniqueReached,
    uniqueReplies,
    positiveOutcomes,
    reachedRate: assigned > 0 ? Number(((uniqueReached / assigned) * 100).toFixed(1)) : 0,
    replyRate: uniqueReached > 0 ? Number(((uniqueReplies / uniqueReached) * 100).toFixed(1)) : 0,
    positiveRate: uniqueReplies > 0 ? Number(((positiveOutcomes / uniqueReplies) * 100).toFixed(1)) : 0,
  };
}

export interface RawExceptionSend {
  campaignId: string;
  campaignName: string;
  ownerName: string | null;
  status: "FAILED" | "UNKNOWN";
  lastError: string | null;
  updatedAt: Date;
}

export function normalizeExceptionSummary(status: "FAILED" | "UNKNOWN", lastError: string | null): string {
  if (status === "UNKNOWN") {
    return lastError?.trim() || "Uncertain SMTP delivery state — verify before retrying";
  }
  const raw = (lastError ?? "").trim();
  if (!raw) return "SMTP send failed";
  // Strip per-recipient email addresses or queue IDs so identical errors group cleanly
  return raw
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "<recipient>")
    .replace(/\bqueued as [A-Za-z0-9]+\b/gi, "queued")
    .slice(0, 120);
}

export function groupSendExceptions(rows: RawExceptionSend[]): FounderOfficeGroupedExceptionDto[] {
  const groups = new Map<string, FounderOfficeGroupedExceptionDto>();
  for (const row of rows) {
    const summary = normalizeExceptionSummary(row.status, row.lastError);
    const key = `${row.campaignId}:${row.status}:${summary}`;
    const existing = groups.get(key);
    const iso = row.updatedAt.toISOString();
    if (!existing) {
      groups.set(key, {
        id: `exc-${row.campaignId}-${row.status.toLowerCase()}-${groups.size + 1}`,
        kind: row.status === "FAILED" ? "SEND_FAILURE" : "UNKNOWN_SEND",
        campaignId: row.campaignId,
        campaignName: row.campaignName,
        ownerName: row.ownerName,
        count: 1,
        summary,
        latestAt: iso,
        link: `/campaigns/${row.campaignId}?tab=recipients&filter=${row.status.toLowerCase()}`,
      });
    } else {
      existing.count += 1;
      if (iso > existing.latestAt) existing.latestAt = iso;
    }
  }
  return Array.from(groups.values()).sort((a, b) => b.latestAt.localeCompare(a.latestAt));
}

export function buildDayBuckets(days: 7 | 30, now = new Date()): { dateStr: string; label: string }[] {
  const buckets: { dateStr: string; label: string }[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
    const dateStr = d.toISOString().slice(0, 10);
    const label = d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
    buckets.push({ dateStr, label });
  }
  return buckets;
}

export async function getFounderOfficeQueueData(
  filters: FounderOfficeQueueFilterQuery = { days: "7" }
): Promise<FounderOfficeQueueDto> {
  const now = new Date();
  const days: 7 | 30 = filters.days === "30" ? 30 : 7;
  const startOfToday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
  const windowStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1), 0, 0, 0, 0));

  const [allUsers, allCampaigns] = await Promise.all([
    prisma.user.findMany({
      where: { status: "ACTIVE" },
      select: { id: true, name: true, email: true, role: true },
      orderBy: { name: "asc" },
    }),
    prisma.campaign.findMany({
      select: {
        id: true,
        name: true,
        status: true,
        createdById: true,
        updatedAt: true,
        contactListId: true,
        createdBy: { select: { id: true, name: true } },
        contactList: { select: { _count: { select: { members: true } } } },
      },
      orderBy: { updatedAt: "desc" },
    }),
  ]);

  const userMap = new Map(allUsers.map((u) => [u.id, u]));

  const filteredCampaigns = allCampaigns.filter((c) => {
    if (filters.employeeId && c.createdById !== filters.employeeId) return false;
    if (filters.campaignId && c.id !== filters.campaignId) return false;
    return true;
  });

  const matchingCampaignIds = filteredCampaigns.map((c) => c.id);
  const activeCampaignIds = filteredCampaigns
    .filter((c) => ACTIVE_CAMPAIGN_STATUSES.includes(c.status))
    .map((c) => c.id);

  const dayBuckets = buildDayBuckets(days, now);

  if (matchingCampaignIds.length === 0) {
    return {
      dailyMetrics: {
        emailsSentToday: 0,
        uniqueContactsReachedToday: 0,
        repliesRequiringAttention: 0,
        pendingApprovals: 0,
        failedSends: 0,
        bouncedContacts: 0,
        activeCampaignsWithPendingWork: 0,
      },
      dailyActivity: {
        days,
        employees: [],
        points: dayBuckets.map((b) => ({
          date: b.dateStr,
          label: b.label,
          totalSent: 0,
          byEmployee: [],
        })),
      },
      teamActivity: [],
      funnel: buildFounderOfficeFunnel({ assigned: 0, uniqueReached: 0, uniqueReplies: 0, positiveOutcomes: 0 }),
      queue: {
        repliesAwaitingAction: [],
        pendingApprovals: [],
        groupedExceptions: [],
      },
      availableFilters: {
        employees: allUsers.map((u) => ({ id: u.id, name: u.name, role: u.role as UserRole })),
        campaigns: allCampaigns
          .filter((c) => !filters.employeeId || c.createdById === filters.employeeId)
          .map((c) => ({ id: c.id, name: c.name, status: c.status, ownerId: c.createdById })),
      },
    };
  }

  type TodayRow = {
    emailsSentToday: bigint;
    uniqueReachedToday: bigint;
  };
  type DailySeriesRow = {
    day: string;
    ownerId: string | null;
    emailsSent: bigint;
  };
  type CampaignMetricsRow = {
    campaignId: string;
    ownerId: string | null;
    uniqueReached: bigint;
    emailsSent: bigint;
    emailsSentToday: bigint;
    uniqueReplies: bigint;
    bouncedContacts: bigint;
    failedActive: bigint;
    unknownActive: bigint;
    pendingFollowUpApprovals: bigint;
    overdueApprovedFollowUps: bigint;
    hasPendingWork: boolean;
  };
  type FunnelRow = {
    assigned: bigint;
    uniqueReached: bigint;
    uniqueReplies: bigint;
  };
  type PositiveRow = {
    ownerId: string | null;
    positiveCount: bigint;
  };
  type OwnerAssignedRow = {
    ownerId: string | null;
    assigned: bigint;
  };

  const [
    todayRows,
    dailySeriesRows,
    campaignMetricsRows,
    funnelRows,
    positiveTotalRows,
    positiveByOwnerRows,
    ownerAssignedRows,
    needsReplyConvs,
    exceptionSendRows,
    activeWithPendingRows,
    followUpApprovalCampaigns,
    overdueApprovedCampaigns,
  ] = await Promise.all([
    prisma.$queryRaw<TodayRow[]>`
      SELECT
        COUNT(*) FILTER (WHERE s.status = 'SENT' AND s."sentAt" >= ${startOfToday}) AS "emailsSentToday",
        COUNT(DISTINCT lower(s.email)) FILTER (WHERE s.status = 'SENT' AND s."sentAt" >= ${startOfToday}) AS "uniqueReachedToday"
      FROM sends s
      WHERE s."campaignId" = ANY(${matchingCampaignIds})`,

    prisma.$queryRaw<DailySeriesRow[]>`
      SELECT
        to_char(s."sentAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
        COALESCE(s."sentByUserId", c."createdById") AS "ownerId",
        COUNT(*) AS "emailsSent"
      FROM sends s
      JOIN campaigns c ON c.id = s."campaignId"
      WHERE s."campaignId" = ANY(${matchingCampaignIds})
        AND s.status = 'SENT'
        AND s."sentAt" >= ${windowStart}
        AND s."sentAt" <= ${now}
      GROUP BY day, COALESCE(s."sentByUserId", c."createdById")`,

    prisma.$queryRaw<CampaignMetricsRow[]>`
      SELECT
        s."campaignId",
        c."createdById" AS "ownerId",
        COUNT(DISTINCT lower(s.email)) FILTER (WHERE s.status = 'SENT') AS "uniqueReached",
        COUNT(*) FILTER (WHERE s.status = 'SENT') AS "emailsSent",
        COUNT(*) FILTER (WHERE s.status = 'SENT' AND s."sentAt" >= ${startOfToday}) AS "emailsSentToday",
        COUNT(DISTINCT lower(s.email)) FILTER (WHERE s."repliedAt" IS NOT NULL) AS "uniqueReplies",
        COUNT(DISTINCT lower(s.email)) FILTER (WHERE s."bouncedAt" IS NOT NULL) AS "bouncedContacts",
        COUNT(*) FILTER (WHERE s.status = 'FAILED' AND c.status IN ('SENDING', 'PAUSED', 'APPROVED')) AS "failedActive",
        COUNT(*) FILTER (WHERE s.status = 'UNKNOWN' AND c.status IN ('SENDING', 'PAUSED', 'APPROVED')) AS "unknownActive",
        COUNT(*) FILTER (
          WHERE s.status = 'PENDING' AND s."stepIndex" > 0 AND s."approvedAt" IS NULL
            AND s."scheduledFor" <= ${now} AND c.status IN ('SENDING', 'PAUSED', 'APPROVED')
        ) AS "pendingFollowUpApprovals",
        COUNT(*) FILTER (
          WHERE s.status = 'PENDING' AND s."stepIndex" > 0 AND s."approvedAt" IS NOT NULL
            AND s."scheduledFor" <= ${now} AND c.status IN ('SENDING', 'APPROVED')
        ) AS "overdueApprovedFollowUps",
        BOOL_OR(s.status = 'PENDING' AND c.status IN ('SENDING', 'PAUSED', 'APPROVED')) AS "hasPendingWork"
      FROM sends s
      JOIN campaigns c ON c.id = s."campaignId"
      WHERE s."campaignId" = ANY(${matchingCampaignIds})
      GROUP BY s."campaignId", c."createdById"`,

    prisma.$queryRaw<FunnelRow[]>`
      SELECT
        (SELECT COUNT(DISTINCT clm."contactId")
         FROM campaign_members clm
         JOIN campaigns c ON c."contactListId" = clm."contactListId"
         WHERE c.id = ANY(${matchingCampaignIds})) AS assigned,
        COUNT(DISTINCT lower(s.email)) FILTER (WHERE s.status = 'SENT') AS "uniqueReached",
        COUNT(DISTINCT lower(s.email)) FILTER (WHERE s."repliedAt" IS NOT NULL) AS "uniqueReplies"
      FROM sends s
      WHERE s."campaignId" = ANY(${matchingCampaignIds})`,

    prisma.$queryRaw<{ positiveCount: bigint }[]>`
      SELECT COUNT(DISTINCT lower(conv."recipientEmail")) AS "positiveCount"
      FROM conversations conv
      WHERE conv."campaignId" = ANY(${matchingCampaignIds})
        AND (
          conv.status IN ('INTERESTED', 'MEETING_COORDINATION', 'MEETING_SCHEDULED')
          OR conv."meetingAt" IS NOT NULL
          OR (conv.sentiment = 'POSITIVE' AND conv.status NOT IN ('NOT_INTERESTED', 'CLOSED'))
        )`,

    prisma.$queryRaw<PositiveRow[]>`
      SELECT
        COALESCE(conv."ownerId", c."createdById") AS "ownerId",
        COUNT(DISTINCT lower(conv."recipientEmail")) AS "positiveCount"
      FROM conversations conv
      JOIN campaigns c ON c.id = conv."campaignId"
      WHERE conv."campaignId" = ANY(${matchingCampaignIds})
        AND (
          conv.status IN ('INTERESTED', 'MEETING_COORDINATION', 'MEETING_SCHEDULED')
          OR conv."meetingAt" IS NOT NULL
          OR (conv.sentiment = 'POSITIVE' AND conv.status NOT IN ('NOT_INTERESTED', 'CLOSED'))
        )
      GROUP BY COALESCE(conv."ownerId", c."createdById")`,

    prisma.$queryRaw<OwnerAssignedRow[]>`
      SELECT
        c."createdById" AS "ownerId",
        COUNT(DISTINCT clm."contactId") AS assigned
      FROM campaigns c
      JOIN campaign_members clm ON clm."contactListId" = c."contactListId"
      WHERE c.id = ANY(${matchingCampaignIds})
      GROUP BY c."createdById"`,

    prisma.conversation.findMany({
      where: {
        campaignId: { in: matchingCampaignIds },
        status: "NEEDS_REPLY",
      },
      include: {
        campaign: { select: { id: true, name: true, createdBy: { select: { name: true } } } },
        contact: { select: { firstName: true, lastName: true } },
      },
      orderBy: { lastMessageAt: "desc" },
      take: 15,
    }),

    activeCampaignIds.length > 0
      ? prisma.send.findMany({
          where: {
            campaignId: { in: activeCampaignIds },
            status: { in: ["FAILED", "UNKNOWN"] },
          },
          select: {
            campaignId: true,
            status: true,
            lastError: true,
            updatedAt: true,
            campaign: { select: { name: true, createdBy: { select: { name: true } } } },
          },
          orderBy: { updatedAt: "desc" },
          take: 250,
        })
      : Promise.resolve([]),

    activeCampaignIds.length > 0
      ? prisma.send.groupBy({
          by: ["campaignId"],
          where: {
            campaignId: { in: activeCampaignIds },
            status: "PENDING",
          },
          _count: { _all: true },
        })
      : Promise.resolve([]),

    activeCampaignIds.length > 0
      ? prisma.send.groupBy({
          by: ["campaignId"],
          where: {
            campaignId: { in: activeCampaignIds },
            status: "PENDING",
            stepIndex: { gt: 0 },
            approvedAt: null,
            scheduledFor: { lte: now },
          },
          _count: { _all: true },
        })
      : Promise.resolve([]),

    activeCampaignIds.length > 0
      ? prisma.send.groupBy({
          by: ["campaignId"],
          where: {
            campaignId: { in: activeCampaignIds },
            status: "PENDING",
            stepIndex: { gt: 0 },
            approvedAt: { not: null },
            scheduledFor: { lte: now },
          },
          _count: { _all: true },
        })
      : Promise.resolve([]),
  ]);

  const today = todayRows[0] ?? { emailsSentToday: 0n, uniqueReachedToday: 0n };
  const funnelRow = funnelRows[0] ?? { assigned: 0n, uniqueReached: 0n, uniqueReplies: 0n };
  const totalPositive = Number(positiveTotalRows[0]?.positiveCount ?? 0n);

  const campaignMetricsMap = new Map(campaignMetricsRows.map((r) => [r.campaignId, r]));
  const ownerAssignedMap = new Map(ownerAssignedRows.map((r) => [r.ownerId ?? "", Number(r.assigned)]));
  const positiveByOwnerMap = new Map(positiveByOwnerRows.map((r) => [r.ownerId ?? "", Number(r.positiveCount)]));

  const needsReplyCountByOwner = new Map<string, number>();
  for (const conv of needsReplyConvs) {
    const ownerId = conv.ownerId ?? filteredCampaigns.find((c) => c.id === conv.campaignId)?.createdById ?? "";
    needsReplyCountByOwner.set(ownerId, (needsReplyCountByOwner.get(ownerId) ?? 0) + 1);
  }

  let totalFailedActive = 0;
  let totalBounced = 0;
  let totalFollowUpApprovals = 0;
  for (const r of campaignMetricsRows) {
    totalFailedActive += Number(r.failedActive);
    totalBounced += Number(r.bouncedContacts);
    totalFollowUpApprovals += Number(r.pendingFollowUpApprovals);
  }

  const pendingApprovalCampaigns = filteredCampaigns.filter((c) => c.status === "PENDING_APPROVAL");

  // Build Daily Team Activity Graph
  const activeEmployeeIdsInChart = new Set<string>();
  const seriesLookup = new Map<string, Map<string, number>>();
  for (const row of dailySeriesRows) {
    const empId = row.ownerId ?? "unassigned";
    activeEmployeeIdsInChart.add(empId);
    if (!seriesLookup.has(row.day)) seriesLookup.set(row.day, new Map());
    const dayMap = seriesLookup.get(row.day)!;
    dayMap.set(empId, (dayMap.get(empId) ?? 0) + Number(row.emailsSent));
  }

  const chartEmployees = Array.from(activeEmployeeIdsInChart).map((id) => ({
    userId: id,
    userName: id === "unassigned" ? "Unassigned" : (userMap.get(id)?.name ?? "Former Member"),
  }));

  const points: DailyTeamActivityPointDto[] = dayBuckets.map((b) => {
    const dayMap = seriesLookup.get(b.dateStr);
    let totalSent = 0;
    const byEmployee = chartEmployees.map((emp) => {
      const count = dayMap?.get(emp.userId) ?? 0;
      totalSent += count;
      return { userId: emp.userId, userName: emp.userName, emailsSent: count };
    });
    return {
      date: b.dateStr,
      label: b.label,
      totalSent,
      byEmployee,
    };
  });

  // Build Team Activity Table
  const ownerIds = new Set<string>();
  for (const u of allUsers) {
    if (!filters.employeeId || u.id === filters.employeeId) {
      ownerIds.add(u.id);
    }
  }
  for (const c of filteredCampaigns) {
    if (c.createdById) ownerIds.add(c.createdById);
  }

  const teamActivity: FounderOfficeTeamRowDto[] = [];
  for (const uid of ownerIds) {
    const user = userMap.get(uid);
    if (!user) continue;
    const ownedCampaigns = filteredCampaigns.filter((c) => c.createdById === uid);
    if (filters.campaignId && ownedCampaigns.length === 0) continue;

    let uniqueReached = 0;
    let emailsSentToday = 0;
    let uniqueReplies = 0;
    let pendingWork = ownedCampaigns.filter((c) => c.status === "PENDING_APPROVAL").length;
    pendingWork += needsReplyCountByOwner.get(uid) ?? 0;

    const campaignsDto = ownedCampaigns.map((c) => {
      const m = campaignMetricsMap.get(c.id);
      const cReached = Number(m?.uniqueReached ?? 0n);
      const cSent = Number(m?.emailsSent ?? 0n);
      const cSentToday = Number(m?.emailsSentToday ?? 0n);
      const cReplies = Number(m?.uniqueReplies ?? 0n);
      const cPending =
        (c.status === "PENDING_APPROVAL" ? 1 : 0) +
        Number(m?.failedActive ?? 0n) +
        Number(m?.unknownActive ?? 0n) +
        Number(m?.pendingFollowUpApprovals ?? 0n) +
        Number(m?.overdueApprovedFollowUps ?? 0n);

      uniqueReached += cReached;
      emailsSentToday += cSentToday;
      uniqueReplies += cReplies;
      pendingWork +=
        Number(m?.failedActive ?? 0n) +
        Number(m?.unknownActive ?? 0n) +
        Number(m?.pendingFollowUpApprovals ?? 0n) +
        Number(m?.overdueApprovedFollowUps ?? 0n);

      return {
        id: c.id,
        name: c.name,
        status: c.status,
        assignedContacts: c.contactList?._count.members ?? 0,
        uniqueReached: cReached,
        emailsSent: cSent,
        uniqueReplies: cReplies,
        pendingWork: cPending,
        updatedAt: c.updatedAt.toISOString(),
      };
    });

    teamActivity.push({
      userId: user.id,
      userName: user.name,
      userEmail: user.email,
      userRole: user.role as UserRole,
      assignedContacts: ownerAssignedMap.get(uid) ?? 0,
      uniqueReached,
      emailsSentToday,
      uniqueReplies,
      positiveOutcomes: positiveByOwnerMap.get(uid) ?? 0,
      pendingWork,
      campaigns: campaignsDto,
    });
  }

  // Sort team by emails sent today desc, then unique reached desc
  teamActivity.sort((a, b) => b.emailsSentToday - a.emailsSentToday || b.uniqueReached - a.uniqueReached);

  // Build Actionable Queue
  const campaignLookup = new Map(filteredCampaigns.map((c) => [c.id, c]));

  const repliesAwaitingAction: FounderOfficeReplyQueueItemDto[] = needsReplyConvs.map((conv) => ({
    id: conv.id,
    campaignId: conv.campaignId,
    campaignName: conv.campaign.name,
    ownerName: conv.campaign.createdBy?.name ?? null,
    recipientEmail: conv.recipientEmail,
    contactName: [conv.contact?.firstName, conv.contact?.lastName].filter(Boolean).join(" ") || null,
    snippet: conv.snippet,
    status: conv.status,
    lastMessageAt: conv.lastMessageAt.toISOString(),
  }));

  const pendingApprovals: FounderOfficeApprovalItemDto[] = [
    ...pendingApprovalCampaigns.map((c) => ({
      id: `camp-app-${c.id}`,
      kind: "CAMPAIGN_APPROVAL" as const,
      campaignId: c.id,
      campaignName: c.name,
      ownerName: c.createdBy?.name ?? null,
      count: c.contactList?._count.members ?? 0,
      subtitle: "Campaign awaiting initial launch approval",
      link: `/campaigns/${c.id}?tab=review`,
      updatedAt: c.updatedAt.toISOString(),
    })),
    ...followUpApprovalCampaigns
      .filter((g) => g._count._all > 0)
      .map((g) => {
        const c = campaignLookup.get(g.campaignId);
        return {
          id: `fu-app-${g.campaignId}`,
          kind: "FOLLOW_UP_APPROVAL" as const,
          campaignId: g.campaignId,
          campaignName: c?.name ?? "Campaign",
          ownerName: c?.createdBy?.name ?? null,
          count: g._count._all,
          subtitle: `${g._count._all} due follow-up${g._count._all === 1 ? "" : "s"} awaiting human approval`,
          link: `/campaigns/${g.campaignId}?tab=recipients`,
          updatedAt: (c?.updatedAt ?? now).toISOString(),
        };
      }),
  ];

  const groupedExceptions: FounderOfficeGroupedExceptionDto[] = [
    ...groupSendExceptions(
      exceptionSendRows.map((r) => ({
        campaignId: r.campaignId,
        campaignName: r.campaign.name,
        ownerName: r.campaign.createdBy?.name ?? null,
        status: r.status as "FAILED" | "UNKNOWN",
        lastError: r.lastError,
        updatedAt: r.updatedAt,
      }))
    ),
    ...filteredCampaigns
      .filter((c) => c.status === "PAUSED")
      .map((c) => ({
        id: `paused-${c.id}`,
        kind: "CAMPAIGN_PAUSED" as const,
        campaignId: c.id,
        campaignName: c.name,
        ownerName: c.createdBy?.name ?? null,
        count: 1,
        summary: "Campaign is paused — check mailbox or resume sending",
        latestAt: c.updatedAt.toISOString(),
        link: `/campaigns/${c.id}`,
      })),
    ...overdueApprovedCampaigns
      .filter((g) => g._count._all > 0)
      .map((g) => {
        const c = campaignLookup.get(g.campaignId);
        return {
          id: `overdue-fu-${g.campaignId}`,
          kind: "OVERDUE_FOLLOW_UP" as const,
          campaignId: g.campaignId,
          campaignName: c?.name ?? "Campaign",
          ownerName: c?.createdBy?.name ?? null,
          count: g._count._all,
          summary: `${g._count._all} approved follow-up${g._count._all === 1 ? "" : "s"} due for dispatch`,
          latestAt: (c?.updatedAt ?? now).toISOString(),
          link: `/campaigns/${g.campaignId}?tab=recipients&filter=scheduled`,
        };
      }),
  ];

  return {
    dailyMetrics: {
      emailsSentToday: Number(today.emailsSentToday),
      uniqueContactsReachedToday: Number(today.uniqueReachedToday),
      repliesRequiringAttention: needsReplyConvs.length,
      pendingApprovals: pendingApprovalCampaigns.length + totalFollowUpApprovals,
      failedSends: totalFailedActive,
      bouncedContacts: totalBounced,
      activeCampaignsWithPendingWork: activeWithPendingRows.length,
    },
    dailyActivity: {
      days,
      employees: chartEmployees,
      points,
    },
    teamActivity,
    funnel: buildFounderOfficeFunnel({
      assigned: Number(funnelRow.assigned),
      uniqueReached: Number(funnelRow.uniqueReached),
      uniqueReplies: Number(funnelRow.uniqueReplies),
      positiveOutcomes: totalPositive,
    }),
    queue: {
      repliesAwaitingAction,
      pendingApprovals,
      groupedExceptions,
    },
    availableFilters: {
      employees: allUsers.map((u) => ({ id: u.id, name: u.name, role: u.role as UserRole })),
      campaigns: allCampaigns
        .filter((c) => !filters.employeeId || c.createdById === filters.employeeId)
        .map((c) => ({ id: c.id, name: c.name, status: c.status, ownerId: c.createdById })),
    },
  };
}

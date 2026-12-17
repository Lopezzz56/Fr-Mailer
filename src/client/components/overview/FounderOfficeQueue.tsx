import { Fragment, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock3,
  Filter,
  Inbox,
  MessageSquare,
  PauseCircle,
  Plus,
} from "lucide-react";
import { useAuth } from "../../lib/auth";
import { useFounderOfficeQueue } from "../../lib/queries";
import { useTitle } from "../../lib/hooks";
import { num, plural, timeAgo } from "../../lib/format";
import { PageHeader } from "../ui/Navigation";
import { ButtonLink } from "../ui/Button";
import { CampaignStatusBadge } from "../ui/Badge";
import { ErrorState } from "../ui/Feedback";
import { PageLoader } from "../ui/Spinner";
import type {
  DailyTeamActivityPointDto,
  FounderOfficeFunnelDto,
  FounderOfficeTeamRowDto,
} from "@shared/types";

const SERIES_COLORS = [
  "bg-brand",
  "bg-emerald-500",
  "bg-indigo-500",
  "bg-amber-500",
  "bg-sky-500",
  "bg-rose-500",
];

const DOT_COLORS = [
  "bg-brand",
  "bg-emerald-500",
  "bg-indigo-500",
  "bg-amber-500",
  "bg-sky-500",
  "bg-rose-500",
];

function DailyTeamActivityChart({
  days,
  onDaysChange,
  employees,
  points,
}: {
  days: 7 | 30;
  onDaysChange: (next: "7" | "30") => void;
  employees: { userId: string; userName: string }[];
  points: DailyTeamActivityPointDto[];
}) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const maxTotal = Math.max(...points.map((p) => p.totalSent), 4);
  const midTick = Math.round(maxTotal / 2);

  return (
    <section aria-label="Daily Team Activity" className="rounded-xl border border-line bg-surface p-4 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
        <div>
          <h2 className="text-sm font-semibold text-ink">Daily Team Activity</h2>
          <p className="text-xs text-ink-subtle mt-0.5">
            SMTP-accepted email touches per team member (multiple sequence steps count as separate touches; excludes failed and unsent queued emails).
          </p>
        </div>

        <div className="inline-flex rounded-lg border border-line bg-surface-muted/40 p-0.5 text-xs">
          <button
            type="button"
            onClick={() => onDaysChange("7")}
            className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
              days === 7 ? "bg-surface text-ink shadow-sm" : "text-ink-subtle hover:text-ink"
            }`}
          >
            7 days
          </button>
          <button
            type="button"
            onClick={() => onDaysChange("30")}
            className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
              days === 30 ? "bg-surface text-ink shadow-sm" : "text-ink-subtle hover:text-ink"
            }`}
          >
            30 days
          </button>
        </div>
      </div>

      {employees.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-3 text-xs">
          {employees.map((emp, idx) => (
            <div key={emp.userId} className="flex items-center gap-1.5">
              <span className={`h-2.5 w-2.5 rounded-sm ${DOT_COLORS[idx % DOT_COLORS.length]}`} />
              <span className="text-ink-subtle">{emp.userName}</span>
            </div>
          ))}
        </div>
      )}

      <div className="flex gap-2 pt-2">
        {/* Y-axis labels */}
        <div className="flex h-36 flex-col justify-between text-[10px] text-ink-faint pr-1 text-right min-w-[24px]">
          <span>{num(maxTotal)}</span>
          <span>{num(midTick)}</span>
          <span>0</span>
        </div>

        {/* Bars */}
        <div className="flex-1 min-w-0">
          <div className="h-36 flex items-end gap-1 sm:gap-1.5 w-full border-b border-l border-line/70 px-1">
            {points.map((pt, i) => {
              const totalPct = pt.totalSent > 0 ? Math.max(4, Math.round((pt.totalSent / maxTotal) * 100)) : 0;
              const isHovered = hoveredIdx === i;

              return (
                <div
                  key={pt.date}
                  className="relative flex-1 flex flex-col justify-end items-center h-full cursor-pointer"
                  onMouseEnter={() => setHoveredIdx(i)}
                  onMouseLeave={() => setHoveredIdx(null)}
                >
                  {isHovered && (
                    <div className="absolute -top-2 -translate-y-full z-20 whitespace-nowrap rounded-md bg-slate-900 px-2.5 py-1.5 text-[11px] text-white shadow-md pointer-events-none">
                      <p className="font-semibold">{pt.label} · {plural(pt.totalSent, "email")} sent</p>
                      {pt.byEmployee
                        .filter((s) => s.emailsSent > 0)
                        .map((s) => (
                          <p key={s.userId} className="text-slate-200">
                            {s.userName}: {num(s.emailsSent)}
                          </p>
                        ))}
                    </div>
                  )}

                  {pt.totalSent > 0 ? (
                    <div
                      className={`w-full max-w-[28px] flex flex-col-reverse overflow-hidden rounded-t transition-opacity ${
                        isHovered ? "opacity-85" : "opacity-100"
                      }`}
                      style={{ height: `${totalPct}%` }}
                    >
                      {pt.byEmployee.map((seg, sIdx) => {
                        if (seg.emailsSent <= 0) return null;
                        const segPct = (seg.emailsSent / pt.totalSent) * 100;
                        return (
                          <div
                            key={seg.userId}
                            className={SERIES_COLORS[sIdx % SERIES_COLORS.length]}
                            style={{ height: `${segPct}%` }}
                          />
                        );
                      })}
                    </div>
                  ) : (
                    <div className="w-full max-w-[28px] h-[2px] bg-surface-sunken rounded-t" />
                  )}
                </div>
              );
            })}
          </div>

          <div className="flex justify-between items-center text-[10px] text-ink-faint mt-1.5 px-1">
            <span>{points[0]?.label ?? ""}</span>
            <span>{points[Math.floor(points.length / 2)]?.label ?? ""}</span>
            <span>{points[points.length - 1]?.label ?? "Today"}</span>
          </div>
        </div>
      </div>
    </section>
  );
}

function TeamActivityTable({
  rows,
  selectedEmployeeId,
  onSelectEmployee,
}: {
  rows: FounderOfficeTeamRowDto[];
  selectedEmployeeId: string;
  onSelectEmployee: (employeeId: string) => void;
}) {
  const [expandedUserId, setExpandedUserId] = useState<string | null>(null);

  return (
    <section aria-label="Team Activity" className="rounded-xl border border-line bg-surface p-4 shadow-sm">
      <div className="flex items-center justify-between mb-3">
        <div>
          <h2 className="text-sm font-semibold text-ink">Team Activity</h2>
          <p className="text-xs text-ink-subtle mt-0.5">
            Attributed to the responsible campaign owner or sender. Click a row to inspect assigned campaigns.
          </p>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b border-line text-ink-subtle font-medium">
              <th className="pb-2.5 font-medium">Team Member</th>
              <th className="pb-2.5 font-medium text-right">Assigned</th>
              <th className="pb-2.5 font-medium text-right">Unique Reached</th>
              <th className="pb-2.5 font-medium text-right">Sent Today</th>
              <th className="pb-2.5 font-medium text-right">Unique Replies</th>
              <th className="pb-2.5 font-medium text-right">Positive</th>
              <th className="pb-2.5 font-medium text-right">Pending Work</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line/60">
            {rows.length > 0 ? (
              rows.map((row) => {
                const isExpanded = expandedUserId === row.userId;
                return (
                  <Fragment key={row.userId}>
                    <tr
                      onClick={() => setExpandedUserId(isExpanded ? null : row.userId)}
                      className="cursor-pointer hover:bg-surface-muted/40 transition-colors"
                    >
                      <td className="py-2.5">
                        <div className="flex items-center gap-2">
                          {isExpanded ? (
                            <ChevronDown className="h-3.5 w-3.5 text-ink-faint shrink-0" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5 text-ink-faint shrink-0" />
                          )}
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-semibold text-ink">{row.userName}</span>
                              <span className="rounded bg-surface-sunken px-1.5 py-0.2 text-[10px] font-medium text-ink-subtle border border-line/40">
                                {row.userRole.replace("_", " ")}
                              </span>
                            </div>
                            <p className="text-[11px] text-ink-subtle">{row.userEmail}</p>
                          </div>
                        </div>
                      </td>
                      <td className="py-2.5 text-right font-medium text-ink">{num(row.assignedContacts)}</td>
                      <td className="py-2.5 text-right font-semibold text-ink">{num(row.uniqueReached)}</td>
                      <td className="py-2.5 text-right font-semibold text-brand">{num(row.emailsSentToday)}</td>
                      <td className="py-2.5 text-right font-medium text-ink">{num(row.uniqueReplies)}</td>
                      <td className="py-2.5 text-right font-semibold text-emerald-600">{num(row.positiveOutcomes)}</td>
                      <td className="py-2.5 text-right">
                        {row.pendingWork > 0 ? (
                          <span className="inline-flex items-center rounded bg-amber-50 text-amber-800 border border-amber-200 px-2 py-0.5 text-[11px] font-medium">
                            {plural(row.pendingWork, "item")}
                          </span>
                        ) : (
                          <span className="text-[11px] text-ink-faint">Clear</span>
                        )}
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr className="bg-surface-muted/30">
                        <td colSpan={7} className="px-6 py-3">
                          <div className="flex items-center justify-between mb-2">
                            <span className="text-[11px] font-semibold text-ink-subtle uppercase tracking-wide">
                              Assigned Campaigns ({row.campaigns.length})
                            </span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectEmployee(selectedEmployeeId === row.userId ? "" : row.userId);
                              }}
                              className="text-xs font-medium text-brand hover:underline"
                            >
                              {selectedEmployeeId === row.userId ? "Clear employee filter" : "Filter queue to this member"}
                            </button>
                          </div>
                          {row.campaigns.length > 0 ? (
                            <div className="divide-y divide-line/50 rounded-lg border border-line bg-surface">
                              {row.campaigns.map((c) => (
                                <Link
                                  key={c.id}
                                  to={`/campaigns/${c.id}`}
                                  className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-surface-muted/40 transition-colors"
                                >
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span className="font-medium text-ink truncate">{c.name}</span>
                                    <CampaignStatusBadge status={c.status} />
                                  </div>
                                  <div className="flex items-center gap-4 text-[11px] text-ink-subtle shrink-0">
                                    <span>{num(c.assignedContacts)} assigned</span>
                                    <span>{num(c.uniqueReached)} reached</span>
                                    <span>{num(c.emailsSent)} touches</span>
                                    <span>{num(c.uniqueReplies)} replies</span>
                                    {c.pendingWork > 0 && (
                                      <span className="font-medium text-amber-700">{c.pendingWork} pending</span>
                                    )}
                                    <ArrowUpRight className="h-3.5 w-3.5 text-ink-faint" />
                                  </div>
                                </Link>
                              ))}
                            </div>
                          ) : (
                            <p className="text-xs text-ink-subtle">No campaigns assigned to this team member.</p>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })
            ) : (
              <tr>
                <td colSpan={7} className="py-6 text-center text-ink-subtle">
                  No team activity matches the selected filters.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function CompactOperationalFunnel({ funnel }: { funnel: FounderOfficeFunnelDto }) {
  const steps = [
    { label: "1. Assigned", value: funnel.assigned, sub: "Distinct assigned contacts", badge: "100%" },
    { label: "2. Unique Reached", value: funnel.uniqueReached, sub: "SMTP-accepted recipients", badge: `${funnel.reachedRate}% of assigned` },
    { label: "3. Replies", value: funnel.uniqueReplies, sub: "Distinct repliers", badge: `${funnel.replyRate}% of reached` },
    { label: "4. Positive Outcomes", value: funnel.positiveOutcomes, sub: "Interested / meetings", badge: `${funnel.positiveRate}% of replies` },
  ];

  return (
    <section aria-label="Operational Outreach Funnel" className="rounded-xl border border-line bg-surface p-4 shadow-sm">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-sm font-semibold text-ink">Outreach Funnel</h2>
        <span className="text-xs text-ink-subtle">Assigned → Unique Reached → Replies → Positive Outcomes</span>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
        {steps.map((s) => (
          <div key={s.label} className="rounded-lg border border-line/50 bg-surface-muted/40 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-ink-subtle">{s.label}</span>
              <span className="rounded bg-brand/10 px-1.5 py-0.5 text-[10px] font-semibold text-brand">
                {s.badge}
              </span>
            </div>
            <p className="mt-1.5 text-xl font-bold tracking-tight text-ink">{num(s.value)}</p>
            <p className="mt-0.5 text-[11px] text-ink-faint">{s.sub}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

export function FounderOfficeQueue({ mailboxHealthCard }: { mailboxHealthCard: ReactNode }) {
  useTitle("Queue");
  const { can } = useAuth();
  const [days, setDays] = useState<"7" | "30">("7");
  const [employeeId, setEmployeeId] = useState("");
  const [campaignId, setCampaignId] = useState("");

  const queueQuery = useFounderOfficeQueue({
    days,
    ...(employeeId ? { employeeId } : {}),
    ...(campaignId ? { campaignId } : {}),
  });

  if (queueQuery.isPending) return <PageLoader label="Loading Founder Office Queue…" />;
  if (queueQuery.isError) return <ErrorState error={queueQuery.error} onRetry={() => queueQuery.refetch()} />;

  const data = queueQuery.data.data;
  const m = data.dailyMetrics;

  return (
    <>
      <PageHeader
        title="Queue"
        description="Operational coordination, daily team execution, and actionable exceptions."
        actions={
          <div className="flex items-center gap-2">
            <ButtonLink to="/campaigns" variant="secondary">
              All campaigns
            </ButtonLink>
            {can("campaigns.manage") && (
              <ButtonLink to="/campaigns/new" variant="primary" icon={<Plus className="h-4 w-4" />}>
                New campaign
              </ButtonLink>
            )}
          </div>
        }
      />

      <div className="space-y-6">
        {/* Filter bar: Employee & Campaign */}
        <section
          aria-label="Queue Filters"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface p-3 shadow-sm"
        >
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1.5 text-xs text-ink-subtle">
              <Filter className="h-3.5 w-3.5 text-ink-muted" />
              <span className="font-medium">Scope:</span>
            </div>

            <select
              value={employeeId}
              onChange={(e) => {
                setEmployeeId(e.target.value);
                setCampaignId("");
              }}
              aria-label="Filter by team member"
              className="rounded-lg border border-line bg-surface-muted/40 px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-surface focus:outline-none focus:ring-1 focus:ring-brand"
            >
              <option value="">All Team Members</option>
              {data.availableFilters.employees.map((emp) => (
                <option key={emp.id} value={emp.id}>
                  {emp.name}
                </option>
              ))}
            </select>

            <select
              value={campaignId}
              onChange={(e) => setCampaignId(e.target.value)}
              aria-label="Filter by campaign"
              className="rounded-lg border border-line bg-surface-muted/40 px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-surface focus:outline-none focus:ring-1 focus:ring-brand"
            >
              <option value="">All Campaigns</option>
              {data.availableFilters.campaigns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>

          {(employeeId || campaignId) && (
            <button
              type="button"
              onClick={() => {
                setEmployeeId("");
                setCampaignId("");
              }}
              className="text-xs font-medium text-brand hover:underline"
            >
              Reset filters
            </button>
          )}
        </section>

        {/* C. Daily Operational Metrics */}
        <section aria-label="Daily Operational Metrics">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <div className="rounded-xl border border-line bg-surface p-3.5 shadow-sm">
              <p className="text-xs font-medium text-ink-subtle">Emails Sent Today</p>
              <p className="mt-1.5 text-2xl font-bold tracking-tight text-ink">{num(m.emailsSentToday)}</p>
              <p className="mt-0.5 text-[11px] text-ink-faint">SMTP-accepted touches</p>
            </div>
            <div className="rounded-xl border border-line bg-surface p-3.5 shadow-sm">
              <p className="text-xs font-medium text-ink-subtle">Reached Today</p>
              <p className="mt-1.5 text-2xl font-bold tracking-tight text-ink">{num(m.uniqueContactsReachedToday)}</p>
              <p className="mt-0.5 text-[11px] text-ink-faint">Unique contacts emailed</p>
            </div>
            <div className="rounded-xl border border-line bg-surface p-3.5 shadow-sm">
              <p className="text-xs font-medium text-ink-subtle">Replies Needing Action</p>
              <p className="mt-1.5 text-2xl font-bold tracking-tight text-emerald-700">{num(m.repliesRequiringAttention)}</p>
              <p className="mt-0.5 text-[11px] text-ink-faint">Conversations awaiting reply</p>
            </div>
            <div className="rounded-xl border border-line bg-surface p-3.5 shadow-sm">
              <p className="text-xs font-medium text-ink-subtle">Pending Approvals</p>
              <p className="mt-1.5 text-2xl font-bold tracking-tight text-amber-700">{num(m.pendingApprovals)}</p>
              <p className="mt-0.5 text-[11px] text-ink-faint">Campaigns &amp; follow-ups</p>
            </div>
            <div className="rounded-xl border border-line bg-surface p-3.5 shadow-sm">
              <p className="text-xs font-medium text-ink-subtle">Failed &amp; Bounced</p>
              <p className="mt-1.5 text-2xl font-bold tracking-tight text-danger">
                {num(m.failedSends + m.bouncedContacts)}
              </p>
              <p className="mt-0.5 text-[11px] text-ink-faint">
                {num(m.failedSends)} failed · {num(m.bouncedContacts)} bounced
              </p>
            </div>
            <div className="rounded-xl border border-line bg-surface p-3.5 shadow-sm">
              <p className="text-xs font-medium text-ink-subtle">Active w/ Pending</p>
              <p className="mt-1.5 text-2xl font-bold tracking-tight text-ink">{num(m.activeCampaignsWithPendingWork)}</p>
              <p className="mt-0.5 text-[11px] text-ink-faint">Campaigns with queued work</p>
            </div>
          </div>
        </section>

        {/* A. Daily Team Activity Graph */}
        <DailyTeamActivityChart
          days={data.dailyActivity.days}
          onDaysChange={setDays}
          employees={data.dailyActivity.employees}
          points={data.dailyActivity.points}
        />

        {/* B. Team Activity Table */}
        <TeamActivityTable
          rows={data.teamActivity}
          selectedEmployeeId={employeeId}
          onSelectEmployee={(id) => {
            setEmployeeId(id);
            setCampaignId("");
          }}
        />

        {/* E. Compact Operational Funnel */}
        <CompactOperationalFunnel funnel={data.funnel} />

        {/* D. Actionable Queue */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* Replies Awaiting Action */}
          <section aria-label="Replies Awaiting Action" className="rounded-xl border border-line bg-surface shadow-sm">
            <div className="flex items-center justify-between border-b border-line px-4 py-3">
              <div className="flex items-center gap-2">
                <MessageSquare className="h-4 w-4 text-emerald-600" />
                <h2 className="text-sm font-semibold text-ink">Replies Awaiting Action</h2>
              </div>
              <span className="rounded-full bg-surface-muted px-2 py-0.5 text-xs font-medium text-ink-subtle">
                {num(data.queue.repliesAwaitingAction.length)}
              </span>
            </div>
            <div className="divide-y divide-line">
              {data.queue.repliesAwaitingAction.length > 0 ? (
                data.queue.repliesAwaitingAction.map((item) => (
                  <Link
                    key={item.id}
                    to={`/campaigns/${item.campaignId}?tab=recipients&recipient=${encodeURIComponent(item.recipientEmail)}`}
                    className="flex items-center justify-between gap-3 px-4 py-3 text-xs hover:bg-surface-muted/40 transition-colors"
                  >
                    <div className="min-w-0">
                      <p className="font-semibold text-ink truncate">
                        {item.contactName ? `${item.contactName} (${item.recipientEmail})` : item.recipientEmail}
                      </p>
                      {item.snippet && (
                        <p className="mt-0.5 text-ink-subtle line-clamp-1 italic">"{item.snippet}"</p>
                      )}
                      <p className="mt-0.5 text-[11px] text-ink-faint">
                        {item.campaignName}
                        {item.ownerName ? ` · ${item.ownerName}` : ""}
                      </p>
                    </div>
                    <span className="text-[11px] text-ink-subtle shrink-0">{timeAgo(item.lastMessageAt)}</span>
                  </Link>
                ))
              ) : (
                <div className="flex items-center gap-2 px-4 py-6 text-xs text-success">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>No inbound replies awaiting action.</span>
                </div>
              )}
            </div>
          </section>

          {/* Pending Approvals */}
          <section aria-label="Pending Approvals" className="rounded-xl border border-line bg-surface shadow-sm">
            <div className="flex items-center justify-between border-b border-line px-4 py-3">
              <div className="flex items-center gap-2">
                <Inbox className="h-4 w-4 text-amber-600" />
                <h2 className="text-sm font-semibold text-ink">Pending Approvals</h2>
              </div>
              <span className="rounded-full bg-surface-muted px-2 py-0.5 text-xs font-medium text-ink-subtle">
                {num(data.queue.pendingApprovals.length)}
              </span>
            </div>
            <div className="divide-y divide-line">
              {data.queue.pendingApprovals.length > 0 ? (
                data.queue.pendingApprovals.map((item) => (
                  <Link
                    key={item.id}
                    to={item.link}
                    className="flex items-center justify-between gap-3 px-4 py-3 text-xs hover:bg-surface-muted/40 transition-colors"
                  >
                    <div className="min-w-0">
                      <p className="font-semibold text-ink truncate">{item.campaignName}</p>
                      <p className="mt-0.5 text-ink-subtle truncate">
                        {item.subtitle}
                        {item.ownerName ? ` · ${item.ownerName}` : ""}
                      </p>
                    </div>
                    <span className="flex items-center gap-1 font-medium text-brand shrink-0">
                      Review <ArrowUpRight className="h-3.5 w-3.5" />
                    </span>
                  </Link>
                ))
              ) : (
                <div className="flex items-center gap-2 px-4 py-6 text-xs text-success">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>No campaigns or follow-ups awaiting approval.</span>
                </div>
              )}
            </div>
          </section>
        </div>

        {/* Grouped Exceptions & Mailbox Health */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          <section aria-label="Grouped Exceptions" className="lg:col-span-2 rounded-xl border border-line bg-surface shadow-sm">
            <div className="flex items-center justify-between border-b border-line px-4 py-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 text-warning" />
                <h2 className="text-sm font-semibold text-ink">Send Failures, Sequence &amp; Queue Exceptions</h2>
              </div>
              <span className="text-[11px] text-ink-faint">Grouped across active campaigns</span>
            </div>
            <div className="divide-y divide-line">
              {data.queue.groupedExceptions.length > 0 ? (
                data.queue.groupedExceptions.map((exc) => (
                  <Link
                    key={exc.id}
                    to={exc.link}
                    className="flex items-center justify-between gap-3 px-4 py-3 text-xs hover:bg-surface-muted/40 transition-colors"
                  >
                    <div className="flex items-start gap-2.5 min-w-0">
                      {exc.kind === "CAMPAIGN_PAUSED" ? (
                        <PauseCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                      ) : exc.kind === "OVERDUE_FOLLOW_UP" ? (
                        <Clock3 className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
                      ) : (
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
                      )}
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-semibold text-ink">{exc.campaignName}</span>
                          <span className="rounded bg-surface-sunken px-1.5 py-0.2 text-[10px] font-semibold text-ink-subtle border border-line/50">
                            {exc.kind === "SEND_FAILURE"
                              ? `${num(exc.count)} failed`
                              : exc.kind === "UNKNOWN_SEND"
                              ? `${num(exc.count)} unknown`
                              : exc.kind === "OVERDUE_FOLLOW_UP"
                              ? `${num(exc.count)} due`
                              : "Paused"}
                          </span>
                          {exc.ownerName && <span className="text-[11px] text-ink-faint">· {exc.ownerName}</span>}
                        </div>
                        <p className="mt-0.5 text-ink-subtle truncate">{exc.summary}</p>
                      </div>
                    </div>
                    <span className="flex items-center gap-1 font-medium text-brand shrink-0">
                      Inspect <ArrowUpRight className="h-3.5 w-3.5" />
                    </span>
                  </Link>
                ))
              ) : (
                <div className="flex items-center gap-2 px-4 py-6 text-xs text-success">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>No active send failures, sequence errors, or overdue approved follow-ups.</span>
                </div>
              )}
            </div>
          </section>

          <div>{mailboxHealthCard}</div>
        </div>
      </div>
    </>
  );
}

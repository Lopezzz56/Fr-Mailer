// Minimal organisation-wide recipient screening table inside Campaign Review.
// Columns: Recipient | Previous outreach | Screening status | Decision (with progressive detail disclosure).
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { api, errorMessage } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { num } from "../../lib/format";
import { cn } from "../../lib/cn";
import { Panel } from "../ui/Card";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { useToast } from "../ui/Toast";
import {
  SCREENING_CATEGORY_LABELS,
  canRoleOverrideScreeningBlock,
  type ScreeningCategory,
  type ScreeningDecision,
  type ScreeningEvidence,
  type ScreeningSeverity,
} from "@shared/screening";
import { CAMPAIGN_OUTREACH_TYPE_LABELS, type CampaignOutreachType } from "@shared/types";

interface ScreeningRow {
  id: string;
  campaignId: string;
  contactId: string | null;
  email: string;
  name: string;
  severity: ScreeningSeverity;
  category: ScreeningCategory;
  reason: string;
  evidenceHash: string;
  evidence: ScreeningEvidence;
  decision: ScreeningDecision | null;
  effectiveDecision: ScreeningDecision;
  decisionReason: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  stale: boolean;
  requiresAcknowledgement: boolean;
  requiresOverride: boolean;
  hardBlocked: boolean;
}

interface ScreeningResponse {
  campaignId: string;
  campaignPurpose: CampaignOutreachType;
  summary: {
    total: number;
    neverContacted: number;
    previouslyContacted: number;
    previousReplies: number;
    meetingsBooked: number;
    meetingsHeld: number;
    activeConversations: number;
    activeSequences: number;
    suppressedHardBounced: number;
    invalidEmail: number;
    included: number;
    excluded: number;
    eligible: number;
    warningAcknowledged: number;
    blocked: number;
    requiresOverride: number;
    staleCount: number;
  };
  rows: ScreeningRow[];
}

export function RecipientScreeningPanel({ campaignId }: { campaignId: string }) {
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const canOverride = canRoleOverrideScreeningBlock(user?.role);

  const [filter, setFilter] = useState<"ALL" | "PREV_CONTACTED" | "NOT_CONTACTED" | "WARN" | "BLOCK" | "HARD_BLOCK" | "STALE">("ALL");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [showAll, setShowAll] = useState(false);
  const PAGE_SIZE = 50;
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [overrideTarget, setOverrideTarget] = useState<ScreeningRow | null>(null);
  const [overrideReason, setOverrideReason] = useState("");

  const query = useQuery({
    queryKey: ["campaign-screening", campaignId],
    queryFn: () => api.get<ScreeningResponse>(`/api/campaigns/${campaignId}/screening`),
    staleTime: 20_000,
  });

  const refreshScreening = () =>
    queryClient.fetchQuery({
      queryKey: ["campaign-screening", campaignId],
      queryFn: () => api.get<ScreeningResponse>(`/api/campaigns/${campaignId}/screening?refresh=true`),
    });

  const decide = useMutation({
    mutationFn: (payload: { emails: string[]; decision: ScreeningDecision; reason?: string }) =>
      api.post<{ updated: number; skippedHardBlocked: number; skippedRequiresOverride: number }>(
        `/api/campaigns/${campaignId}/screening/decisions`,
        payload
      ),
    onSuccess: (res) => {
      const { updated, skippedHardBlocked, skippedRequiresOverride } = res.data;
      const notes: string[] = [];
      if (skippedHardBlocked) notes.push(`${skippedHardBlocked} hard-blocked skipped`);
      if (skippedRequiresOverride) notes.push(`${skippedRequiresOverride} blocked require override`);
      toast.success(
        `Updated ${updated} recipient${updated === 1 ? "" : "s"}`,
        notes.length ? notes.join(" · ") : undefined
      );
      setSelected(new Set());
      setOverrideTarget(null);
      setOverrideReason("");
      void queryClient.invalidateQueries({ queryKey: ["campaign-screening", campaignId] });
      void queryClient.invalidateQueries({ queryKey: ["campaign-review", campaignId] });
    },
    onError: (err) => toast.error("Couldn't save screening decision", errorMessage(err)),
  });

  const data = query.data?.data;
  const rows = data?.rows ?? [];

  const counts = useMemo(() => {
    let prevContacted = 0;
    let notContacted = 0;
    let warn = 0;
    let block = 0;
    let hardBlock = 0;
    let stale = 0;
    for (const r of rows) {
      if (r.evidence.latestSend) prevContacted++;
      else if (r.category === "NEVER_CONTACTED") notContacted++;
      if (r.severity === "WARN") warn++;
      if (r.severity === "BLOCK") block++;
      if (r.severity === "HARD_BLOCK") hardBlock++;
      if (r.stale) stale++;
    }
    return { all: rows.length, prevContacted, notContacted, warn, block, hardBlock, stale };
  }, [rows]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (filter === "PREV_CONTACTED" && !r.evidence.latestSend) return false;
      if (filter === "NOT_CONTACTED" && (r.evidence.latestSend || r.category !== "NEVER_CONTACTED")) return false;
      if (filter === "STALE" && !r.stale) return false;
      if ((filter === "WARN" || filter === "BLOCK" || filter === "HARD_BLOCK") && r.severity !== filter) return false;
      if (q && !r.email.toLowerCase().includes(q) && !r.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [rows, filter, search]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const visibleRows = showAll ? filtered : filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  if (query.isPending) {
    return (
      <Panel title="Recipient screening" description="Checking prior outreach across the organisation…">
        <p className="text-xs text-ink-subtle">Loading…</p>
      </Panel>
    );
  }
  if (query.isError || !data) {
    return (
      <Panel title="Recipient screening">
        <p className="text-xs text-danger">Couldn't load recipient screening. Try refreshing.</p>
      </Panel>
    );
  }

  const s = data.summary;
  const toggleOne = (email: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(email)) next.delete(email);
      else next.add(email);
      return next;
    });
  };

  const unexcludedContactedEmails = rows
    .filter((r) => r.evidence.latestSend && !r.hardBlocked && r.effectiveDecision !== "EXCLUDE")
    .map((r) => r.email);
  const excludedContactedCount = rows.filter(
    (r) => r.evidence.latestSend && !r.hardBlocked && r.effectiveDecision === "EXCLUDE"
  ).length;

  return (
    <Panel
      title="Recipient screening"
      description={`${num(s.total)} total · ${num(s.neverContacted)} new · ${num(s.previouslyContacted)} previously contacted · ${num(s.blocked)} blocked · ${num(s.excluded)} excluded (${CAMPAIGN_OUTREACH_TYPE_LABELS[data.campaignPurpose] ?? data.campaignPurpose})`}
      actions={
        <Button size="sm" variant="ghost" loading={query.isFetching} onClick={() => void refreshScreening()} icon={<RefreshCw className="h-3.5 w-3.5" />}>
          Re-screen
        </Button>
      }
    >
      <div className="space-y-3">
        {/* Compact filter + search + bulk action bar */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                ["ALL", `All (${num(counts.all)})`],
                ["PREV_CONTACTED", `Previously contacted (${num(counts.prevContacted)})`],
                ["WARN", `Warnings (${num(counts.warn)})`],
                ["BLOCK", `Blocked (${num(counts.block)})`],
                ["HARD_BLOCK", `Hard block (${num(counts.hardBlock)})`],
                ["NOT_CONTACTED", `Not contacted (${num(counts.notContacted)})`],
                ...(counts.stale > 0 ? ([["STALE", `Stale (${num(counts.stale)})`]] as const) : []),
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => { setFilter(key); setPage(1); }}
                className={cn(
                  "rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors",
                  filter === key ? "bg-brand text-white" : "text-ink-subtle hover:text-ink hover:bg-surface-muted"
                )}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {unexcludedContactedEmails.length > 0 ? (
              <Button
                size="sm"
                variant="secondary"
                loading={decide.isPending}
                disabled={decide.isPending}
                title="Excludes all recipients who were previously contacted so you don't email them twice."
                onClick={() => decide.mutate({ emails: unexcludedContactedEmails, decision: "EXCLUDE" })}
              >
                Exclude already contacted ({num(unexcludedContactedEmails.length)})
              </Button>
            ) : excludedContactedCount > 0 ? (
              <Badge tone="success">
                All {num(excludedContactedCount)} contacted excluded
              </Badge>
            ) : null}
            {selected.size > 0 && (
              <>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={decide.isPending}
                  onClick={() => decide.mutate({ emails: [...selected], decision: "EXCLUDE" })}
                >
                  Exclude ({selected.size})
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={decide.isPending}
                  onClick={() => decide.mutate({ emails: [...selected], decision: "INCLUDE" })}
                >
                  Include ({selected.size})
                </Button>
              </>
            )}
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search…"
              className="w-40 rounded-md border border-line bg-surface px-2.5 py-1 text-xs text-ink focus:outline-none focus:ring-1 focus:ring-brand"
            />
          </div>
        </div>

        {/* Inline Founder/Founder Office override prompt */}
        {overrideTarget && (
          <div className="rounded-lg border border-warning/30 bg-warning-soft p-3 text-xs space-y-2">
            <p className="font-medium text-warning">
              Override block for {overrideTarget.email} ({SCREENING_CATEGORY_LABELS[overrideTarget.category]})
            </p>
            <input
              type="text"
              value={overrideReason}
              onChange={(e) => setOverrideReason(e.target.value)}
              placeholder="Written reason for override (audited)…"
              className="w-full rounded-md border border-warning/30 bg-surface px-2.5 py-1.5 text-xs text-ink placeholder:text-ink-faint focus:border-brand focus:outline-none"
            />
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="primary"
                disabled={overrideReason.trim().length < 3 || decide.isPending}
                onClick={() =>
                  decide.mutate({
                    emails: [overrideTarget.email],
                    decision: "OVERRIDE",
                    reason: overrideReason.trim(),
                  })
                }
              >
                Confirm override
              </Button>
              <Button size="sm" variant="ghost" onClick={() => { setOverrideTarget(null); setOverrideReason(""); }}>
                Cancel
              </Button>
            </div>
          </div>
        )}

        {/* Clean 4-column table: Recipient | Previous outreach | Screening status | Decision */}
        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-line bg-surface-muted/30 text-left text-ink-subtle">
                <th className="p-2.5 w-8"></th>
                <th className="p-2.5 font-medium">Recipient</th>
                <th className="p-2.5 font-medium">Previous outreach</th>
                <th className="p-2.5 font-medium">Screening status</th>
                <th className="p-2.5 font-medium text-right">Decision</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line/60">
              {visibleRows.map((r) => {
                const ev = r.evidence;
                const badgeTone =
                  r.severity === "HARD_BLOCK" || r.severity === "BLOCK"
                    ? "danger"
                    : r.severity === "WARN"
                    ? "warning"
                    : "success";
                const hasExtraDetails = Boolean(ev.latestSend?.fromEmail || ev.latestMeeting || r.decisionReason);

                return (
                  <tr key={r.id} className="hover:bg-surface-muted/20 align-top">
                    <td className="p-2.5">
                      <input
                        type="checkbox"
                        checked={selected.has(r.email)}
                        onChange={() => toggleOne(r.email)}
                        className="rounded border-line mt-0.5"
                      />
                    </td>
                    <td className="p-2.5 min-w-[170px]">
                      <div className="font-medium text-ink truncate">{r.name}</div>
                      <div className="text-[11px] text-ink-subtle truncate">{r.email}</div>
                    </td>
                    <td className="p-2.5 min-w-[210px] text-[11px] text-ink-subtle">
                      {ev.latestSend ? (
                        <div>
                          <span className="text-ink">{ev.latestSend.campaignName}</span>
                          {" · "}
                          {ev.latestSend.ownerName || "Unknown"}
                          {" · "}
                          {ev.latestSend.sentAt.slice(0, 10)}
                        </div>
                      ) : (
                        <span>{r.severity === "CLEAR" ? "No prior outreach" : r.reason}</span>
                      )}
                      {hasExtraDetails && (
                        <details className="mt-1">
                          <summary className="cursor-pointer text-[11px] text-brand hover:underline">
                            Details
                          </summary>
                          <div className="mt-1 space-y-0.5 text-ink-subtle">
                            {ev.latestSend && <div>{r.reason}</div>}
                            {ev.latestSend?.fromEmail && <div>From: {ev.latestSend.fromEmail}</div>}
                            {ev.latestMeeting && (
                              <div>
                                Meeting: {ev.latestMeeting.status}
                                {ev.latestMeeting.meetingAt ? ` (${ev.latestMeeting.meetingAt.slice(0, 10)})` : ""}
                              </div>
                            )}
                            {r.decisionReason && <div className="italic text-amber-800">Override: {r.decisionReason}</div>}
                          </div>
                        </details>
                      )}
                    </td>
                    <td className="p-2.5 whitespace-nowrap">
                      <div className="inline-flex items-center gap-1">
                        <Badge tone={badgeTone}>{SCREENING_CATEGORY_LABELS[r.category]}</Badge>
                        {r.stale && <Badge tone="warning">Stale</Badge>}
                      </div>
                    </td>
                    <td className="p-2.5 text-right whitespace-nowrap">
                      <div className="inline-flex items-center justify-end gap-2">
                        <span
                          className={cn(
                            "text-[11px] font-medium",
                            r.effectiveDecision === "EXCLUDE"
                              ? "text-danger"
                              : r.effectiveDecision === "OVERRIDE"
                              ? "text-amber-700"
                              : "text-ink-subtle"
                          )}
                        >
                          {r.effectiveDecision === "INCLUDE"
                            ? "Included"
                            : r.effectiveDecision === "EXCLUDE"
                            ? "Excluded"
                            : r.effectiveDecision === "OVERRIDE"
                            ? "Overridden"
                            : "Acknowledged"}
                        </span>
                        {!r.hardBlocked && r.severity === "WARN" && r.requiresAcknowledgement && (
                          <button
                            type="button"
                            className="text-[11px] font-medium text-brand hover:underline"
                            onClick={() => decide.mutate({ emails: [r.email], decision: "ACKNOWLEDGE" })}
                          >
                            Acknowledge
                          </button>
                        )}
                        {!r.hardBlocked && r.severity === "BLOCK" && canOverride && r.effectiveDecision !== "OVERRIDE" && (
                          <button
                            type="button"
                            className="text-[11px] font-medium text-amber-700 hover:underline"
                            onClick={() => { setOverrideTarget(r); setOverrideReason(""); }}
                          >
                            Override
                          </button>
                        )}
                        {!r.hardBlocked && r.severity !== "BLOCK" && r.effectiveDecision === "EXCLUDE" && (
                          <button
                            type="button"
                            className="text-[11px] font-medium text-brand hover:underline"
                            onClick={() => decide.mutate({ emails: [r.email], decision: "INCLUDE" })}
                          >
                            Include
                          </button>
                        )}
                        {!r.hardBlocked && r.effectiveDecision !== "EXCLUDE" && (
                          <button
                            type="button"
                            className="text-[11px] font-medium text-danger hover:underline"
                            onClick={() => decide.mutate({ emails: [r.email], decision: "EXCLUDE" })}
                          >
                            Exclude
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={5} className="p-4 text-center text-ink-subtle">
                    No recipients match the current filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          {filtered.length > PAGE_SIZE && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-3 py-2 text-[11px] text-ink-subtle">
              <span>
                {showAll
                  ? `Showing all ${num(filtered.length)} matching recipients.`
                  : `Showing ${(safePage - 1) * PAGE_SIZE + 1}–${Math.min(safePage * PAGE_SIZE, filtered.length)} of ${num(filtered.length)} matching recipients.`}
              </span>
              <div className="flex items-center gap-2">
                {!showAll && (
                  <>
                    <button
                      type="button"
                      disabled={safePage <= 1}
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      className="font-medium text-ink disabled:opacity-40 hover:underline"
                    >
                      Previous
                    </button>
                    <span>Page {safePage} of {totalPages}</span>
                    <button
                      type="button"
                      disabled={safePage >= totalPages}
                      onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                      className="font-medium text-ink disabled:opacity-40 hover:underline"
                    >
                      Next
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setShowAll((v) => !v)}
                  className="font-medium text-brand hover:underline"
                >
                  {showAll ? "Paginate" : `Show all (${num(filtered.length)})`}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </Panel>
  );
}

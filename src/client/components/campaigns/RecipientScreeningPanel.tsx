// Stage 1: Smart Recipient Screening Panel inside Campaign Review.
// Shows organisation-wide outreach history (excluding current campaign), supports individual & bulk
// Include / Exclude / Acknowledge decisions, and Founder/Founder Office reasoned overrides.
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Ban, CheckCircle2, RefreshCw, ShieldAlert } from "lucide-react";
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

  const [filter, setFilter] = useState<"ALL" | "HARD_BLOCK" | "BLOCK" | "WARN" | "STALE" | "CLEAR">("ALL");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [overrideTarget, setOverrideTarget] = useState<ScreeningRow | null>(null);
  const [overrideReason, setOverrideReason] = useState("");

  const query = useQuery({
    queryKey: ["campaign-screening", campaignId],
    queryFn: () => api.get<ScreeningResponse>(`/api/campaigns/${campaignId}/screening`),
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

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (filter === "STALE" && !r.stale) return false;
      if (filter !== "ALL" && filter !== "STALE" && r.severity !== filter) return false;
      if (q && !r.email.toLowerCase().includes(q) && !r.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [rows, filter, search]);

  if (query.isPending) {
    return (
      <Panel title="Organisation-wide Recipient Screening" description="Checking outreach history across all campaigns and employees…">
        <p className="text-xs text-ink-subtle">Screening recipients…</p>
      </Panel>
    );
  }
  if (query.isError || !data) {
    return (
      <Panel title="Organisation-wide Recipient Screening">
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

  const previouslyContactedEmails = rows.filter((r) => r.evidence.latestSend && !r.hardBlocked).map((r) => r.email);
  const diffPurposeEmails = rows.filter((r) => r.category === "PREVIOUS_CONTACT_DIFF_PURPOSE").map((r) => r.email);

  return (
    <Panel
      title="Organisation-wide Recipient Screening"
      description={`Checked against all other campaigns and employees (purpose: ${CAMPAIGN_OUTREACH_TYPE_LABELS[data.campaignPurpose] ?? data.campaignPurpose}). Current campaign records are excluded.`}
      actions={
        <Button size="sm" variant="secondary" loading={query.isFetching} onClick={() => query.refetch()} icon={<RefreshCw className="h-3.5 w-3.5" />}>
          Re-screen
        </Button>
      }
    >
      <div className="space-y-4">
        {/* Compact screening summary counts */}
        <div className="flex flex-wrap gap-2 text-xs">
          <Badge tone="neutral">{num(s.total)} Total</Badge>
          <Badge tone="success">{num(s.neverContacted)} New</Badge>
          <Badge tone="warning">{num(s.previouslyContacted)} Previously contacted</Badge>
          <Badge tone="warning">{num(s.previousReplies)} Previous replies</Badge>
          <Badge tone="danger">{num(s.meetingsBooked)} Meetings booked</Badge>
          <Badge tone="danger">{num(s.activeSequences)} Active sequences</Badge>
          <Badge tone="danger">{num(s.suppressedHardBounced)} Suppressed / bounced</Badge>
          <Badge tone="danger">{num(s.invalidEmail)} Invalid / missing</Badge>
        </div>

        {/* Decision totals */}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7 rounded-lg border border-line bg-surface-muted/40 p-3 text-xs">
          <div><span className="text-ink-subtle block">Included</span><span className="font-semibold text-ink">{num(s.included)}</span></div>
          <div><span className="text-ink-subtle block">Excluded</span><span className="font-semibold text-ink">{num(s.excluded)}</span></div>
          <div><span className="text-ink-subtle block">Eligible</span><span className="font-semibold text-success">{num(s.eligible)}</span></div>
          <div><span className="text-ink-subtle block">Acknowledged</span><span className="font-semibold text-ink">{num(s.warningAcknowledged)}</span></div>
          <div><span className="text-ink-subtle block">Blocked</span><span className="font-semibold text-danger">{num(s.blocked)}</span></div>
          <div><span className="text-ink-subtle block">Needs Override</span><span className="font-semibold text-amber-700">{num(s.requiresOverride)}</span></div>
          <div><span className="text-ink-subtle block">Stale</span><span className="font-semibold text-amber-700">{num(s.staleCount)}</span></div>
        </div>

        {/* Filter pills + search + bulk actions */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ["ALL", "All"],
                ["HARD_BLOCK", "Hard blocks / Invalid"],
                ["BLOCK", "Blocks"],
                ["WARN", "Warnings"],
                ["STALE", "Stale"],
                ["CLEAR", "Clear"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={cn(
                  "rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors",
                  filter === key ? "bg-ink text-white" : "border border-line bg-surface text-ink-subtle hover:text-ink"
                )}
              >
                {label}
              </button>
            ))}
          </div>
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search email or name…"
            className="rounded-md border border-line bg-surface px-2.5 py-1 text-xs text-ink focus:outline-none focus:ring-1 focus:ring-brand"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          {previouslyContactedEmails.length > 0 && (
            <Button
              size="sm"
              variant="secondary"
              disabled={decide.isPending}
              onClick={() => decide.mutate({ emails: previouslyContactedEmails, decision: "EXCLUDE" })}
            >
              Exclude all previously contacted ({num(previouslyContactedEmails.length)})
            </Button>
          )}
          {diffPurposeEmails.length > 0 && (
            <Button
              size="sm"
              variant="secondary"
              disabled={decide.isPending}
              onClick={() => decide.mutate({ emails: diffPurposeEmails, decision: "ACKNOWLEDGE" })}
            >
              Acknowledge different purpose ({num(diffPurposeEmails.length)})
            </Button>
          )}
          {selected.size > 0 && (
            <>
              <Button
                size="sm"
                variant="secondary"
                disabled={decide.isPending}
                onClick={() => decide.mutate({ emails: [...selected], decision: "EXCLUDE" })}
              >
                Exclude selected ({selected.size})
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={decide.isPending}
                onClick={() => decide.mutate({ emails: [...selected], decision: "INCLUDE" })}
              >
                Include selected eligible ({selected.size})
              </Button>
            </>
          )}
        </div>

        {/* Inline Founder/Founder Office Override Prompt */}
        {overrideTarget && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs space-y-2">
            <p className="font-semibold text-amber-900">
              Override block for {overrideTarget.email} ({SCREENING_CATEGORY_LABELS[overrideTarget.category]})
            </p>
            <p className="text-amber-800">{overrideTarget.reason}</p>
            <input
              type="text"
              value={overrideReason}
              onChange={(e) => setOverrideReason(e.target.value)}
              placeholder="Mandatory written reason for override (audited)…"
              className="w-full rounded-md border border-amber-300 bg-white px-2.5 py-1.5 text-xs text-ink"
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
                Confirm Override
              </Button>
              <Button size="sm" variant="ghost" onClick={() => { setOverrideTarget(null); setOverrideReason(""); }}>
                Cancel
              </Button>
            </div>
          </div>
        )}

        {/* Table */}
        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-line bg-surface-muted/40 text-left text-ink-subtle">
                <th className="p-2 w-8"></th>
                <th className="p-2 font-medium">Recipient</th>
                <th className="p-2 font-medium">Status</th>
                <th className="p-2 font-medium">Previous Outreach / Evidence</th>
                <th className="p-2 font-medium">Decision</th>
                <th className="p-2 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line/60">
              {filtered.slice(0, 100).map((r) => {
                const ev = r.evidence;
                const badgeTone =
                  r.severity === "HARD_BLOCK" || r.severity === "BLOCK"
                    ? "danger"
                    : r.severity === "WARN"
                    ? "warning"
                    : "success";
                return (
                  <tr key={r.id} className="hover:bg-surface-muted/30">
                    <td className="p-2">
                      <input
                        type="checkbox"
                        checked={selected.has(r.email)}
                        onChange={() => toggleOne(r.email)}
                        className="rounded border-line"
                      />
                    </td>
                    <td className="p-2 min-w-[160px]">
                      <div className="font-medium text-ink truncate">{r.name}</div>
                      <div className="text-[11px] font-mono text-ink-subtle truncate">{r.email}</div>
                    </td>
                    <td className="p-2">
                      <div className="flex flex-wrap items-center gap-1">
                        <Badge tone={badgeTone}>
                          {r.severity === "HARD_BLOCK" && <Ban className="mr-1 h-3 w-3 inline" />}
                          {r.severity === "BLOCK" && <ShieldAlert className="mr-1 h-3 w-3 inline" />}
                          {r.severity === "WARN" && <AlertTriangle className="mr-1 h-3 w-3 inline" />}
                          {r.severity === "CLEAR" && <CheckCircle2 className="mr-1 h-3 w-3 inline" />}
                          {SCREENING_CATEGORY_LABELS[r.category]}
                        </Badge>
                        {r.stale && <Badge tone="warning">Stale</Badge>}
                      </div>
                    </td>
                    <td className="p-2 max-w-[300px] text-[11px] text-ink-subtle">
                      <div className="text-ink">{r.reason}</div>
                      {ev.latestSend && (
                        <div>
                          {ev.latestSend.campaignName} · {ev.latestSend.ownerName || "Unknown"} ·{" "}
                          {ev.latestSend.sentAt.slice(0, 10)}
                          {ev.latestSend.fromEmail ? ` · from ${ev.latestSend.fromEmail}` : ""}
                        </div>
                      )}
                      {ev.latestMeeting && (
                        <div>
                          Meeting: {ev.latestMeeting.status}
                          {ev.latestMeeting.meetingAt ? ` (${ev.latestMeeting.meetingAt.slice(0, 10)})` : ""}
                        </div>
                      )}
                      {r.decisionReason && (
                        <div className="italic text-amber-800">Override reason: {r.decisionReason}</div>
                      )}
                    </td>
                    <td className="p-2">
                      <Badge
                        tone={
                          r.effectiveDecision === "EXCLUDE"
                            ? "danger"
                            : r.effectiveDecision === "OVERRIDE"
                            ? "warning"
                            : r.effectiveDecision === "ACKNOWLEDGE"
                            ? "info"
                            : "success"
                        }
                      >
                        {r.effectiveDecision}
                      </Badge>
                    </td>
                    <td className="p-2 text-right whitespace-nowrap space-x-1">
                      {!r.hardBlocked && r.severity === "WARN" && r.requiresAcknowledgement && (
                        <Button size="sm" variant="secondary" className="h-6 px-2 text-[11px]" onClick={() => decide.mutate({ emails: [r.email], decision: "ACKNOWLEDGE" })}>
                          Acknowledge
                        </Button>
                      )}
                      {!r.hardBlocked && r.severity === "BLOCK" && canOverride && r.effectiveDecision !== "OVERRIDE" && (
                        <Button size="sm" variant="secondary" className="h-6 px-2 text-[11px]" onClick={() => { setOverrideTarget(r); setOverrideReason(""); }}>
                          Override
                        </Button>
                      )}
                      {!r.hardBlocked && r.severity !== "BLOCK" && r.effectiveDecision === "EXCLUDE" && (
                        <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" onClick={() => decide.mutate({ emails: [r.email], decision: "INCLUDE" })}>
                          Include
                        </Button>
                      )}
                      {!r.hardBlocked && r.effectiveDecision !== "EXCLUDE" && (
                        <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px] text-danger" onClick={() => decide.mutate({ emails: [r.email], decision: "EXCLUDE" })}>
                          Exclude
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={6} className="p-4 text-center text-ink-subtle">
                    No recipients match the current filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          {filtered.length > 100 && (
            <p className="border-t border-line px-3 py-2 text-[11px] text-ink-subtle">
              Showing first 100 of {num(filtered.length)} matching recipients. Use search or filters to narrow.
            </p>
          )}
        </div>
      </div>
    </Panel>
  );
}

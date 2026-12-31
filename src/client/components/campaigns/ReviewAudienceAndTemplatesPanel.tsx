// Campaign-scoped reviewer inspection for submitted audience & personalization.
// Uses existing FR-Mailer Panel, Badge, Button, and Callout components/tokens.
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { api, errorMessage, qs } from "../../lib/api";
import { num } from "../../lib/format";
import { Panel } from "../ui/Card";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Callout } from "../ui/Feedback";

interface ReviewAudienceItem {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  title: string | null;
  customFields: Record<string, string>;
  personalizationStatus: "READY" | "FALLBACK" | "MISSING";
  missingFields: string[];
  fallbackFields: string[];
  unresolvedPlaceholders: string[];
  effectiveGreeting: string;
  suppressed: boolean;
  suppressionReason: string | null;
}

interface ReviewAudienceResponse {
  campaignId: string;
  audienceId: string;
  audienceName: string;
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  summary: {
    total: number;
    fullyPersonalized: number;
    usingFallback: number;
    missingRequired: number;
    unresolvedPlaceholders: number;
    suppressed: number;
    invalidTemplateVariables: string[];
  };
  items: ReviewAudienceItem[];
}

export function ReviewAudienceAndTemplatesPanel({
  campaignId,
}: {
  campaignId: string;
}) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"all" | "ready" | "fallback" | "missing" | "suppressed">("all");
  const [page, setPage] = useState(1);

  const audience = useQuery({
    queryKey: ["campaign-review-audience", campaignId, { page, search, filter }],
    queryFn: () =>
      api.get<ReviewAudienceResponse>(
        `/api/campaigns/${campaignId}/review-audience${qs({ page, pageSize: 25, search, filter })}`
      ),
    staleTime: 20_000,
  });

  const data = audience.data?.data;

  return (
    <div className="space-y-6">
      {/* Submitted Audience & Personalization Validation */}
      <Panel
        title="Submitted audience & personalization"
        description={
          data
            ? `${data.audienceName} · ${num(data.summary.total)} recipients submitted for review`
            : "Inspect every recipient and verify how personalization fields resolve."
        }
        flush
      >
        {audience.isError ? (
          <div className="p-5">
            <Callout tone="danger" title="Could not load submitted audience">
              <p className="text-xs">{errorMessage(audience.error)}</p>
              <div className="mt-2">
                <Button size="sm" variant="secondary" onClick={() => audience.refetch()}>
                  Retry
                </Button>
              </div>
            </Callout>
          </div>
        ) : audience.isPending || !data ? (
          <div className="p-5 text-xs text-ink-subtle">Loading submitted audience...</div>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="success">{num(data.summary.fullyPersonalized)} fully personalized</Badge>
                {data.summary.usingFallback > 0 && (
                  <Badge tone="warning">{num(data.summary.usingFallback)} using fallback</Badge>
                )}
                {data.summary.missingRequired > 0 && (
                  <Badge tone="danger">{num(data.summary.missingRequired)} missing required</Badge>
                )}
                {data.summary.suppressed > 0 && (
                  <Badge tone="neutral">{num(data.summary.suppressed)} suppressed</Badge>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-faint" />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => {
                      setSearch(e.target.value);
                      setPage(1);
                    }}
                    placeholder="Search email, name, company..."
                    className="h-8 w-56 rounded-lg border border-line bg-surface pl-8 pr-3 text-xs text-ink placeholder:text-ink-faint focus:border-brand focus:outline-none"
                  />
                </div>
                <select
                  aria-label="Filter recipients"
                  value={filter}
                  onChange={(e) => {
                    setFilter(e.target.value as typeof filter);
                    setPage(1);
                  }}
                  className="h-8 rounded-lg border border-line bg-surface px-2.5 text-xs text-ink"
                >
                  <option value="all">All recipients</option>
                  <option value="ready">Fully personalized</option>
                  <option value="fallback">Using fallback</option>
                  <option value="missing">Missing required</option>
                  <option value="suppressed">Suppressed</option>
                </select>
              </div>
            </div>

            {data.summary.invalidTemplateVariables.length > 0 && (
              <div className="border-b border-line px-5 py-3">
                <Callout tone="danger" title="Template syntax or variable issues">
                  {data.summary.invalidTemplateVariables.join(" ")}
                </Callout>
              </div>
            )}

            {data.items.length === 0 ? (
              <div className="p-5 text-xs text-ink-faint">No recipients match the current filter.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-line bg-surface-muted text-left text-[11px] font-medium text-ink-subtle">
                      <th className="py-2 pl-5 pr-3">Recipient</th>
                      <th className="py-2 px-3">Company</th>
                      <th className="py-2 px-3">Greeting preview</th>
                      <th className="py-2 pl-3 pr-5">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {data.items.map((item) => (
                      <tr key={item.id}>
                        <td className="py-2.5 pl-5 pr-3">
                          <div className="font-medium text-ink">{item.email}</div>
                          <div className="text-[11px] text-ink-subtle">
                            {[item.firstName, item.lastName].filter(Boolean).join(" ") || "No name on record"}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-ink-subtle">{item.company || "—"}</td>
                        <td className="py-2.5 px-3 text-ink">{item.effectiveGreeting || "—"}</td>
                        <td className="py-2.5 pl-3 pr-5">
                          <div className="flex flex-wrap items-center gap-1">
                            {item.suppressed && <Badge tone="danger">Suppressed</Badge>}
                            {item.personalizationStatus === "READY" && <Badge tone="success">Personalized</Badge>}
                            {item.personalizationStatus === "FALLBACK" && (
                              <Badge tone="warning">
                                Fallback: {item.fallbackFields.join(", ")}
                              </Badge>
                            )}
                            {item.personalizationStatus === "MISSING" && (
                              <Badge tone="danger">
                                Missing: {item.missingFields.join(", ") || item.unresolvedPlaceholders.join(", ")}
                              </Badge>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {data.totalPages > 1 && (
              <div className="flex items-center justify-between border-t border-line px-5 py-3 text-xs text-ink-subtle">
                <span>
                  Page {data.page} of {data.totalPages} ({num(data.total)} matching)
                </span>
                <div className="flex gap-2">
                  <Button size="sm" disabled={data.page <= 1} onClick={() => setPage((p) => p - 1)}>
                    Previous
                  </Button>
                  <Button size="sm" disabled={data.page >= data.totalPages} onClick={() => setPage((p) => p + 1)}>
                    Next
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </Panel>
    </div>
  );
}

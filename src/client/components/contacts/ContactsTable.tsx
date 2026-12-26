// Contacts table with search, selection, bulk actions and detail drawer (used on Contacts and List pages)
import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Loader2, Users } from "lucide-react";
import { api, errorMessage } from "../../lib/api";
import { useContactVerificationSummary, useContacts, useInvalidate } from "../../lib/queries";
import { useDebounced } from "../../lib/hooks";
import { useAuth } from "../../lib/auth";
import { contactName, num, plural, timeAgo } from "../../lib/format";
import { Card } from "../ui/Card";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { SearchInput } from "../ui/Field";
import { DataTable, Pagination, type Column } from "../ui/DataTable";
import { FilterChips } from "../ui/Navigation";
import { Callout, EmptyState, ErrorState } from "../ui/Feedback";
import { ConfirmDialog } from "../ui/Overlay";
import { useToast } from "../ui/Toast";
import { ContactDrawer } from "./ContactDrawer";
import { AddToListDialog } from "./ContactDialogs";
import {
  CONTACT_PERSONA_LABELS,
  HOTEL_SEGMENT_LABELS,
  SUPPRESSION_REASON_LABELS,
  type ContactDto,
  type ContactPersona,
  type HotelSegment,
} from "@shared/types";

export function ContactsTable({ listId, listName, emptyAction }: { listId?: string; listName?: string; emptyAction?: React.ReactNode }) {
  const { can } = useAuth();
  const toast = useToast();
  const invalidate = useInvalidate();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"all" | "no_list" | "suppressed" | "valid" | "invalid" | "risky" | "unknown" | "unverified">("all");
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [openId, setOpenId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<null | "add" | "remove" | "delete">(null);
  const contacts = useContacts({ page, search: useDebounced(search), listId, filter: filter === "all" ? undefined : filter });
  const summaryQuery = useContactVerificationSummary(listId);
  const summary = summaryQuery.data?.data;
  const prevPendingRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (summary && prevPendingRef.current !== undefined && prevPendingRef.current !== summary.pending) {
      void invalidate("contacts");
    }
    prevPendingRef.current = summary?.pending;
  }, [summary?.pending]); // eslint-disable-line react-hooks/exhaustive-deps
  const ids = [...selected];

  const verifyContacts = useMutation({
    mutationFn: (targetIds?: string[]) =>
      api.post<{ verified: number; counts: { VALID: number; INVALID: number; RISKY: number; UNKNOWN: number } }>(
        "/api/contacts/verify",
        targetIds?.length ? { ids: targetIds, force: true } : { force: false }
      ),
    onSuccess: (res) => {
      void invalidate("contacts", "campaigns");
      const { VALID, INVALID, RISKY, UNKNOWN } = res.data.counts;
      toast.success(
        `Verified ${plural(res.data.verified, "contact")}`,
        `${VALID} valid · ${INVALID} invalid · ${RISKY} risky · ${UNKNOWN} unknown`
      );
      setSelected(new Set());
    },
    onError: (err) => toast.error("Verification failed", errorMessage(err)),
  });

  const removeFromList = useMutation({
    mutationFn: () => api.post(`/api/lists/${listId}/members/remove`, { contactIds: ids }),
    onSuccess: async () => {
      await invalidate("contacts", "lists");
      toast.success(`Removed from ${listName}`, plural(ids.length, "contact"));
      setSelected(new Set());
      setDialog(null);
    },
    onError: (err) => toast.error("Couldn't remove", errorMessage(err)),
  });
  const remove = useMutation({
    mutationFn: () => api.post<{ deleted: number }>("/api/contacts/delete", { ids }),
    onSuccess: async (res) => {
      await invalidate("contacts", "lists", "overview");
      toast.success("Contacts deleted", plural(res.data.deleted, "contact"));
      setSelected(new Set());
      setDialog(null);
    },
    onError: (err) => toast.error("Couldn't delete", errorMessage(err)),
  });

  const columns: Column<ContactDto>[] = [
    {
      key: "name",
      header: "Contact",
      cell: (c) => {
        const linkedCount = c.person?.emailCount ?? c.linkedEmails?.length ?? 0;
        return (
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <p className="truncate font-medium">{contactName(c) || c.email}</p>
              {linkedCount > 1 && (
                <span
                  className="shrink-0 rounded border border-line bg-surface-muted px-1.5 py-0.5 text-[10px] font-medium text-ink-muted"
                  title={`${linkedCount} email addresses linked to this person`}
                >
                  +{linkedCount - 1} {linkedCount - 1 === 1 ? "email" : "emails"}
                </span>
              )}
            </div>
            {contactName(c) && <p className="truncate text-xs text-ink-subtle">{c.email}</p>}
            {c.company && <p className="truncate text-xs text-ink-muted sm:hidden">{c.company}</p>}
          </div>
        );
      },
      className: "max-w-[260px]",
    },
    {
      key: "company",
      header: "Company",
      headerClassName: "hidden sm:table-cell",
      cell: (c) => (
        <div className="min-w-0">
          <p className="truncate">{c.company ?? <span className="text-ink-faint">—</span>}</p>
          {c.title && <p className="truncate text-xs text-ink-subtle">{c.title}</p>}
        </div>
      ),
      className: "hidden sm:table-cell max-w-[200px]",
    },
    {
      key: "classification",
      header: "Segment & Persona",
      headerClassName: "hidden md:table-cell",
      cell: (c) => {
        const seg = c.hotelSegment ? (HOTEL_SEGMENT_LABELS[c.hotelSegment as HotelSegment] ?? c.hotelSegment) : null;
        const per = c.contactPersona ? (CONTACT_PERSONA_LABELS[c.contactPersona as ContactPersona] ?? c.contactPersona) : null;
        const custom = c.customFields && typeof c.customFields === "object" ? (c.customFields as Record<string, unknown>) : null;
        const partnerCat = custom ? String(custom["partner_category"] || custom["category"] || custom["partnership_category"] || "").trim() : "";
        const isVerified =
          c.hotelSegmentStatus === "VERIFIED" ||
          c.hotelSegmentStatus === "MANUAL" ||
          c.contactPersonaStatus === "VERIFIED" ||
          c.contactPersonaStatus === "MANUAL";
        const isGuessed = (c.hotelSegmentStatus === "GUESSED" || c.contactPersonaStatus === "GUESSED") && !isVerified;

        if (!seg && !per && !partnerCat) {
          return <span className="text-xs text-ink-faint">—</span>;
        }

        return (
          <div className="flex flex-wrap items-center gap-1">
            {seg && (
              <span className="rounded border border-line bg-surface-muted px-1.5 py-0.5 text-[11px] font-medium text-ink-muted">
                {seg}
              </span>
            )}
            {partnerCat ? (
              <span className="rounded border border-brand/20 bg-brand-soft/50 dark:bg-brand/15 px-1.5 py-0.5 text-[11px] font-medium text-brand-ink dark:text-brand-hover">
                {partnerCat}
              </span>
            ) : null}
            {per && (
              <span className="rounded border border-line bg-surface-muted px-1.5 py-0.5 text-[11px] font-medium text-ink-muted">
                {per}
              </span>
            )}
            {isVerified && (
              <span className="text-[11px] font-semibold text-emerald-600" title="Verified attribute">
                ✓
              </span>
            )}
            {isGuessed && (
              <span className="text-[11px] font-medium text-amber-600" title="Unverified estimate">
                ~
              </span>
            )}
          </div>
        );
      },
      className: "hidden md:table-cell max-w-[220px]",
    },
    {
      key: "lists",
      header: "Lists",
      headerClassName: "hidden lg:table-cell",
      className: "hidden lg:table-cell",
      cell: (c) =>
        c.suppression ? (
          <Badge tone="warning">{SUPPRESSION_REASON_LABELS[c.suppression.reason]}</Badge>
        ) : c.lists.length ? (
          <span className="text-xs text-ink-muted">{c.lists.slice(0, 2).map((l) => l.name).join(", ")}{c.lists.length > 2 ? ` +${c.lists.length - 2}` : ""}</span>
        ) : (
          <span className="text-xs text-ink-faint">No list</span>
        ),
    },
    {
      key: "verification",
      header: "Email Status",
      cell: (c) => {
        const st = c.emailVerificationStatus;
        const title = c.emailVerificationReason
          ? `${c.emailVerificationReason}${c.emailVerifiedAt ? ` (${timeAgo(c.emailVerifiedAt)})` : ""}`
          : "Not yet verified";
        if (!st) return <span className="text-xs text-ink-faint" title={title}>Unverified</span>;
        const tone = st === "VALID" ? "success" : st === "INVALID" ? "danger" : st === "RISKY" ? "warning" : "neutral";
        const label = st === "VALID" ? "Valid" : st === "INVALID" ? "Invalid" : st === "RISKY" ? "Risky" : "Unknown";
        return (
          <span title={title}>
            <Badge tone={tone}>{label}</Badge>
          </span>
        );
      },
    },
    {
      key: "added",
      header: "Added",
      headerClassName: "hidden sm:table-cell",
      className: "hidden sm:table-cell",
      cell: (c) => <span className="whitespace-nowrap text-ink-muted">{timeAgo(c.importedAt)}</span>
    },
  ];

  const total = contacts.data?.pagination?.total;
  const isFiltered = Boolean(search) || filter !== "all";

  return (
    <Card>
      {summary && summary.total > 0 && (
        <div className="border-b border-line bg-surface-muted/30 px-4 py-2.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-ink-subtle">Email verification:</span>
              <Badge tone="success">{num(summary.valid)} Valid</Badge>
              <Badge tone="danger">{num(summary.invalid)} Invalid</Badge>
              <Badge tone="warning">{num(summary.risky)} Risky</Badge>
              <Badge tone="neutral">{num(summary.unknown)} Unknown</Badge>
              {summary.pending > 0 && (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-brand/10 px-2.5 py-0.5 text-[11px] font-medium text-brand">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  {num(summary.pending)} Pending verification
                </span>
              )}
            </div>
            {summary.pending === 0 && (summary.invalid > 0 || summary.risky > 0 || summary.unknown > 0) && (
              <span className="text-[11px] text-ink-subtle">
                Click any contact to edit email or remove from list
              </span>
            )}
          </div>
          {listId && (summary.invalid > 0 || summary.pending > 0) && (
            <Callout tone="warning" title="Some addresses need attention">
              {summary.invalid > 0
                ? `${plural(summary.invalid, "invalid address")} will be excluded from campaigns. `
                : ""}
              {summary.pending > 0
                ? `${plural(summary.pending, "address")} ${summary.pending === 1 ? "is" : "are"} still being verified.`
                : "Filter by Invalid to edit or remove them before launching."}
            </Callout>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line p-4">
        <div className="flex flex-wrap items-center gap-3 w-full sm:w-auto">
          <SearchInput value={search} onChange={(v) => { setSearch(v); setPage(1); }} placeholder="Search name, email or company" className="w-full sm:w-72" />
          <FilterChips
            label="Filter contacts"
            value={filter}
            onChange={(f) => { setFilter(f); setPage(1); }}
            options={[
              { key: "all", label: "All" },
              ...(!listId ? [{ key: "no_list" as const, label: "Not in a list" }] : []),
              { key: "suppressed", label: "Suppressed" },
              { key: "valid", label: "Valid" },
              { key: "invalid", label: "Invalid" },
              { key: "risky", label: "Risky" },
              { key: "unknown", label: "Unknown" },
              { key: "unverified", label: "Pending" },
            ]}
          />
        </div>
        {selected.size > 0 && can("contacts.manage") ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] text-ink-muted">{plural(selected.size, "selected", "selected")}</span>
            <Button size="sm" loading={verifyContacts.isPending} onClick={() => verifyContacts.mutate(ids)}>
              Verify selected
            </Button>
            <Button size="sm" onClick={() => setDialog("add")}>Add to list</Button>
            {listId && <Button size="sm" onClick={() => setDialog("remove")}>Remove from list</Button>}
            <Button size="sm" variant="danger-ghost" onClick={() => setDialog("delete")}>Delete</Button>
          </div>
        ) : (
          <div className="flex items-center gap-3">
            {can("contacts.manage") && (
              <Button size="sm" variant="secondary" loading={verifyContacts.isPending} onClick={() => verifyContacts.mutate(undefined)}>
                Verify unverified
              </Button>
            )}
            {total !== undefined && <span className="tabular text-[13px] text-ink-subtle">{plural(total, "contact")}</span>}
          </div>
        )}
      </div>

      {contacts.isError ? (
        <ErrorState error={contacts.error} onRetry={() => contacts.refetch()} />
      ) : (
        <>
          <DataTable
            columns={columns}
            rows={contacts.data?.data}
            rowKey={(c) => c.id}
            loading={contacts.isPending}
            onRowClick={(c) => setOpenId(c.id)}
            selection={can("contacts.manage") ? { selected, onChange: setSelected } : undefined}
            caption="Contacts"
            empty={isFiltered ? <EmptyState title="No matching contacts" description="Try a different search or filter." /> : <EmptyState icon={Users} title={listId ? "This list is empty" : "No contacts yet"} description={listId ? "Add contacts from the Contacts page, or import a file into this list." : "Import a CSV or Excel file to get started."} action={emptyAction} />}
          />
          <Pagination pagination={contacts.data?.pagination} onPage={setPage} />
        </>
      )}

      {openId && <ContactDrawer contactId={openId} onClose={() => setOpenId(null)} />}
      {dialog === "add" && <AddToListDialog contactIds={ids} onClose={() => setDialog(null)} onDone={() => { setDialog(null); setSelected(new Set()); }} />}
      <ConfirmDialog
        open={dialog === "remove"}
        onClose={() => setDialog(null)}
        onConfirm={() => removeFromList.mutate()}
        loading={removeFromList.isPending}
        tone="primary"
        title={`Remove ${plural(ids.length, "contact")} from ${listName}?`}
        description="They stay in your contacts and other lists. Campaigns already approved aren't affected."
        confirmLabel="Remove from list"
      />
      <ConfirmDialog
        open={dialog === "delete"}
        onClose={() => setDialog(null)}
        onConfirm={() => remove.mutate()}
        loading={remove.isPending}
        title={`Delete ${plural(ids.length, "contact")}?`}
        description="They're removed from every list. Their past campaign messages stay in the logs. This can't be undone."
        confirmLabel="Delete contacts"
      />
    </Card>
  );
}

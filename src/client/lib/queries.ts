// Query keys and data hooks — one place per resource, so invalidation is consistent
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, qs } from "./api";
import type {
  ActivityDto,
  CampaignDetailDto,
  CampaignRecipientsResponseDto,
  CampaignReviewDto,
  CampaignStatus,
  CampaignSummaryDto,
  ContactDto,
  ContactVerificationSummaryDto,
  ContactListDto,
  ConversationStatus,
  EnrichmentDto,
  MailboxStatusDto,
  OverviewDto,
  PersonDetailDto,
  PersonSummaryDto,
  SendDto,
  SuppressionDto,
  TemplateDto,
  WorkspaceTemplateAnalyticsDto,
  WorkspaceQueueDto,
  TemplateAnalyticsQuery,
  OverviewFilterQuery,
  FounderOfficeQueueDto,
  FounderOfficeQueueFilterQuery,
  CampaignAnalyticsSummaryDto,
  NotificationItemDto,
} from "@shared/types";
import type { TeamMemberDto, CampaignCollaboratorDto } from "@shared/auth";
import type { WriterContextDto } from "@shared/template-writer";

export const keys = {
  overview: ["overview"] as const,
  overviewFiltered: (p: Record<string, unknown> = {}) => ["overview", p] as const,
  founderOfficeQueue: (p: Record<string, unknown> = {}) => ["overview", "founder-office-queue", p] as const,
  workQueue: ["workspace", "work-queue"] as const,
  contacts: (p: Record<string, unknown>) => ["contacts", p] as const,
  contact: (id: string) => ["contacts", "detail", id] as const,
  persons: (p: Record<string, unknown>) => ["persons", p] as const,
  person: (id: string) => ["persons", "detail", id] as const,
  contactFields: ["contacts", "fields"] as const,
  imports: ["contacts", "imports"] as const,
  lists: ["lists"] as const,
  templates: (search = "") => ["templates", search] as const,
  template: (id: string) => ["templates", "detail", id] as const,
  writer: ["templates", "writer"] as const,
  campaigns: (p: Record<string, unknown>) => ["campaigns", p] as const,
  campaign: (id: string) => ["campaigns", "detail", id] as const,
  review: (id: string) => ["campaigns", "review", id] as const,
  sends: (id: string, p: Record<string, unknown>) => ["campaigns", "sends", id, p] as const,
  recipients: (id: string, p: Record<string, unknown>) => ["campaigns", "recipients", id, p] as const,
  suppressions: (p: Record<string, unknown>) => ["suppressions", p] as const,
  enrichment: (contactId: string) => ["enrichment", contactId] as const,
  mailbox: ["mailbox"] as const,
  notifications: ["notifications"] as const,
  team: ["team"] as const,
  activity: (page: number) => ["activity", page] as const,
  templateAnalytics: (p: Record<string, unknown> = {}) => ["analytics", "templates", p] as const,
};

export type ContactDetail = ContactDto & { history: (SendDto & { campaign: { id: string; name: string } })[] };
export type SendDetail = SendDto & { subject: string; html: string; text: string; events: { id: string; type: string; occurredAt: string; detail: Record<string, unknown> }[] };
export type CampaignDetail = CampaignDetailDto & { waitingReason: string | null };
export interface ImportBatchDto {
  id: string;
  fileName: string;
  list: { id: string; name: string } | null;
  createdBy: { id: string; name: string } | null;
  totalRows: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  duplicatePolicy: string;
  createdAt: string;
}

export const useOverview = (p: OverviewFilterQuery = { dateRange: "30d" }) =>
  useQuery({
    queryKey: keys.overviewFiltered(p as Record<string, unknown>),
    queryFn: () => api.get<OverviewDto>(`/api/overview${qs(p)}`),
    staleTime: 20_000,
    refetchInterval: 60_000,
  });

export const useWorkspaceQueue = () =>
  useQuery({
    queryKey: keys.workQueue,
    queryFn: () => api.get<WorkspaceQueueDto>("/api/overview/work-queue"),
    staleTime: 20_000,
    refetchInterval: 60_000,
  });

export const useFounderOfficeQueue = (p: FounderOfficeQueueFilterQuery = { days: "7" }) =>
  useQuery({
    queryKey: keys.founderOfficeQueue(p as Record<string, unknown>),
    queryFn: () => api.get<FounderOfficeQueueDto>(`/api/overview/founder-office-queue${qs(p)}`),
    staleTime: 20_000,
    refetchInterval: 60_000,
  });

export const useContacts = (p: { page: number; search: string; listId?: string; filter?: string }) =>
  useQuery({
    queryKey: keys.contacts(p),
    queryFn: () => api.get<ContactDto[]>(`/api/contacts${qs({ page: p.page, pageSize: 25, search: p.search, listId: p.listId, filter: p.filter })}`),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });

export const useContactVerificationSummary = (listId?: string) =>
  useQuery({
    queryKey: ["contacts", "verification-summary", listId ?? "all"] as const,
    queryFn: () => api.get<ContactVerificationSummaryDto>(`/api/contacts/verification-summary${qs({ listId })}`),
    staleTime: 30_000,
    refetchInterval: (query) => ((query.state.data?.data.pending ?? 0) > 0 ? 3_000 : false),
  });

export const useContact = (id: string | null) =>
  useQuery({ queryKey: keys.contact(id ?? ""), queryFn: () => api.get<ContactDetail>(`/api/contacts/${id}`), enabled: Boolean(id) });

export const usePersons = (p: { search: string; enabled?: boolean }) =>
  useQuery({
    queryKey: keys.persons({ search: p.search }),
    queryFn: () => api.get<PersonSummaryDto[]>(`/api/persons${qs({ page: 1, pageSize: 10, search: p.search })}`),
    enabled: p.enabled ?? true,
    staleTime: 10_000,
  });

export const usePerson = (id: string | null) =>
  useQuery({
    queryKey: keys.person(id ?? ""),
    queryFn: () => api.get<PersonDetailDto>(`/api/persons/${id}`),
    enabled: Boolean(id),
  });

export const useContactFields = () =>
  useQuery({ queryKey: keys.contactFields, queryFn: () => api.get<{ name: string; count: number }[]>("/api/contacts/fields"), staleTime: 60_000 });

/** Merge fields with coverage, and whether AI drafting is switched on */
export const useWriterContext = (enabled = true) =>
  useQuery({ queryKey: keys.writer, queryFn: () => api.get<WriterContextDto>("/api/templates/ai/context"), staleTime: 60_000, enabled });

export const useImports = () => useQuery({ queryKey: keys.imports, queryFn: () => api.get<ImportBatchDto[]>("/api/contacts/imports") });

export const useLists = () =>
  useQuery({ queryKey: keys.lists, queryFn: () => api.get<ContactListDto[]>("/api/lists"), staleTime: 30_000 });

export const useTemplates = (opts?: string | { search?: string; scope?: string; category?: string; campaignId?: string }) => {
  const p = typeof opts === "string" ? { search: opts } : (opts ?? {});
  return useQuery({
    queryKey: ["templates", p],
    queryFn: () => api.get<TemplateDto[]>(`/api/templates${qs(p)}`),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
};

export const useCollaborators = (campaignId: string) =>
  useQuery({
    queryKey: ["campaigns", campaignId, "collaborators"],
    queryFn: () => api.get<CampaignCollaboratorDto[]>(`/api/campaigns/${campaignId}/collaborators`),
    enabled: Boolean(campaignId),
  });

export const useTemplate = (id: string | undefined) =>
  useQuery({ queryKey: keys.template(id ?? ""), queryFn: () => api.get<TemplateDto>(`/api/templates/${id}`), enabled: Boolean(id) });

export const useTemplateAnalytics = (p: TemplateAnalyticsQuery = {}) =>
  useQuery({
    queryKey: keys.templateAnalytics(p as Record<string, unknown>),
    queryFn: () => api.get<WorkspaceTemplateAnalyticsDto>(`/api/analytics/templates${qs(p)}`),
    placeholderData: keepPreviousData,
  });

export const useCampaigns = (p: { status?: CampaignStatus; search?: string }) =>
  useQuery({
    queryKey: keys.campaigns(p),
    queryFn: () => api.get<CampaignSummaryDto[]>(`/api/campaigns${qs(p)}`),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
    refetchInterval: (q) => (q.state.data?.data.some((c) => c.status === "SENDING") ? 10_000 : false),
  });

export const useCampaign = (id: string) =>
  useQuery({
    queryKey: keys.campaign(id),
    queryFn: () => api.get<CampaignDetail>(`/api/campaigns/${id}`),
    staleTime: 10_000,
    refetchInterval: (q) => (q.state.data?.data.status === "SENDING" ? 10_000 : false),
  });

export const useCampaignAnalytics = (id: string) =>
  useQuery({
    queryKey: ["campaigns", id, "analytics"],
    queryFn: () => api.get<CampaignAnalyticsSummaryDto>(`/api/analytics/campaigns/${id}`),
    enabled: Boolean(id),
    staleTime: 30_000,
  });

export const useReview = (id: string, enabled: boolean) =>
  useQuery({ queryKey: keys.review(id), queryFn: () => api.get<CampaignReviewDto>(`/api/campaigns/${id}/review`), enabled });

export const useSends = (
  id: string,
  p: { page: number; filter: string; conversationStatus?: string; search: string },
  live: boolean
) =>
  useQuery({
    queryKey: keys.sends(id, p),
    queryFn: () =>
      api.get<SendDto[]>(
        `/api/campaigns/${id}/sends${qs({
          page: p.page,
          pageSize: 25,
          filter: p.filter === "all" ? undefined : p.filter,
          conversationStatus: p.conversationStatus === "all" ? undefined : p.conversationStatus,
          search: p.search,
        })}`
      ),
    placeholderData: keepPreviousData,
    staleTime: 10_000,
    refetchInterval: live ? 10_000 : false,
  });

export const useCampaignRecipients = (
  id: string,
  p: { page: number; filter: string; conversationStatus?: string; search: string },
  live: boolean
) =>
  useQuery({
    queryKey: keys.recipients(id, p),
    queryFn: () =>
      api.get<CampaignRecipientsResponseDto>(
        `/api/campaigns/${id}/recipients${qs({
          page: p.page,
          pageSize: 25,
          filter: p.filter === "all" ? undefined : p.filter,
          conversationStatus: p.conversationStatus === "all" ? undefined : p.conversationStatus,
          search: p.search,
        })}`
      ),
    placeholderData: keepPreviousData,
    staleTime: 10_000,
    refetchInterval: live ? 10_000 : false,
  });

export const useCampaignConversationCounts = (id: string) =>
  useQuery({
    queryKey: ["campaigns", id, "conversation-counts"],
    queryFn: () =>
      api
        .get<{
          total: number;
          counts: Record<ConversationStatus, number>;
        }>(`/api/campaigns/${id}/conversation-counts`)
        .then((r) => r.data),
    staleTime: 5000,
  });

export const useSuppressions = (p: { page: number; search: string; reason?: string }) =>
  useQuery({
    queryKey: keys.suppressions(p),
    queryFn: () => api.get<SuppressionDto[]>(`/api/suppressions${qs({ page: p.page, pageSize: 25, search: p.search, reason: p.reason })}`),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });

export const useEnrichment = (contactId: string | null) =>
  useQuery({ queryKey: keys.enrichment(contactId ?? ""), queryFn: () => api.get<EnrichmentDto[]>(`/api/enrichment/contact/${contactId}`), enabled: Boolean(contactId) });

export const useMailbox = () =>
  useQuery({ queryKey: keys.mailbox, queryFn: () => api.get<MailboxStatusDto>("/api/mailbox"), staleTime: 30_000 });

export const useTeam = (enabled = true) =>
  useQuery({ queryKey: keys.team, queryFn: () => api.get<TeamMemberDto[]>("/api/users"), enabled, staleTime: 30_000 });

export const useActivity = (page: number, enabled = true) =>
  useQuery({ queryKey: keys.activity(page), queryFn: () => api.get<ActivityDto[]>(`/api/activity${qs({ page, pageSize: 30 })}`), enabled, placeholderData: keepPreviousData, staleTime: 15_000 });

export const useNotifications = () =>
  useQuery({
    queryKey: keys.notifications,
    queryFn: () => api.get<NotificationItemDto[]>("/api/notifications"),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });

/** Invalidate everything a campaign change can affect */
export function useInvalidate() {
  const qc = useQueryClient();
  return (...prefixes: string[]) => Promise.all(prefixes.map((p) => qc.invalidateQueries({ queryKey: [p] })));
}

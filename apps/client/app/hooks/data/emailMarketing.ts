import { keepPreviousData, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  IEmailTemplateDocument,
  IEmailJobDocument,
  IEmailSendAttemptDocument,
  EmailCategory,
  EmailJobStatus,
  EmailJobOverallStatus,
  EmailSendStatus,
  type EmailComputedVariable,
  type EmailJobArchivedFilter,
  type EmailAudienceSegment,
  type EmailRecipientFilter,
} from '@bike4mind/common';
import { PaginatedResponse } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';

// ================== TEMPLATES ==================

interface ListTemplatesParams {
  page?: number;
  limit?: number;
  search?: string;
  category?: EmailCategory;
}

/** The From and Reply-To a campaign using the template sends with; mirrors server-utils mailer/sender.ts. */
export interface ResolvedCampaignSender {
  from: string;
  replyTo?: string;
  source: 'template' | 'global';
  ignoredReason?: string;
}

export type EmailTemplateWithSender = IEmailTemplateDocument & { resolvedSender?: ResolvedCampaignSender };

export const useEmailTemplates = (params: ListTemplatesParams = {}) => {
  return useQuery<PaginatedResponse<EmailTemplateWithSender>>({
    queryKey: ['email-templates', params],
    queryFn: async () => {
      const response = await api.get('/api/admin/email/templates', { params });
      return response.data;
    },
  });
};

export const useEmailTemplate = (id: string) => {
  return useQuery<EmailTemplateWithSender>({
    queryKey: ['email-template', id],
    queryFn: async () => {
      const response = await api.get(`/api/admin/email/templates/${id}`);
      return response.data;
    },
    enabled: !!id,
  });
};

interface CreateTemplateData {
  name: string;
  slug: string;
  description?: string;
  subject: string;
  htmlContent: string;
  textContent?: string;
  preheader?: string;
  category: EmailCategory;
  /** Sender overrides; blank falls back to the global sender. */
  fromName?: string;
  fromAddress?: string;
  replyTo?: string;
  variables?: string[];
  isActive?: boolean;
}

export const useCreateEmailTemplate = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (data: CreateTemplateData) => {
      const response = await api.post('/api/admin/email/templates', data);
      return response.data as IEmailTemplateDocument;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['email-templates'] });
    },
  });
};

interface UpdateTemplateData extends Partial<CreateTemplateData> {
  id: string;
}

export const useUpdateEmailTemplate = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, ...data }: UpdateTemplateData) => {
      const response = await api.put(`/api/admin/email/templates/${id}`, data);
      return response.data as IEmailTemplateDocument;
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ['email-templates'] });
      queryClient.invalidateQueries({ queryKey: ['email-template', variables.id] });
    },
  });
};

export const useDeleteEmailTemplate = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      await api.delete(`/api/admin/email/templates/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['email-templates'] });
    },
  });
};

export const useCloneEmailTemplate = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      const response = await api.post(`/api/admin/email/templates/${id}/clone`);
      return response.data as IEmailTemplateDocument;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['email-templates'] });
    },
  });
};

// ================== JOBS ==================

interface ListJobsParams {
  page?: number;
  limit?: number;
  status?: EmailJobStatus;
  excludeTest?: boolean;
  archived?: EmailJobArchivedFilter;
  startDate?: string;
  endDate?: string;
}

export const useEmailJobs = (params: ListJobsParams = {}) => {
  return useQuery<PaginatedResponse<IEmailJobDocument>>({
    queryKey: ['email-jobs', params],
    queryFn: async () => {
      const response = await api.get('/api/admin/email/jobs', { params });
      return response.data;
    },
    placeholderData: keepPreviousData,
    // A row shown as sending keeps polling, so its chip and Cancel button follow the job once it finishes.
    refetchInterval: query =>
      query.state.data?.data.some(job => job.overallStatus === EmailJobOverallStatus.SENDING) ? 5000 : false,
  });
};

export const useEmailJob = (id: string) => {
  return useQuery<IEmailJobDocument>({
    queryKey: ['email-job', id],
    queryFn: async () => {
      const response = await api.get(`/api/admin/email/jobs/${id}`);
      return response.data;
    },
    enabled: !!id,
  });
};

interface CreateJobData {
  name: string;
  templateId: string;
  subject?: string;
  variables?: Record<string, string>;
  computedVariables?: EmailComputedVariable[];
  recipientFilter?: EmailRecipientFilter;
  isTestMode?: boolean;
  testEmailAddresses?: string[];
  /** Generated once per unsaved form; a repeated create with it returns the job the first one made. */
  draftKey?: string;
}

export const useCreateEmailJob = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (data: CreateJobData) => {
      const response = await api.post('/api/admin/email/jobs', data);
      return response.data as IEmailJobDocument;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['email-jobs'] });
    },
  });
};

export const useUpdateEmailJob = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, ...data }: { id: string } & Partial<CreateJobData>) => {
      const response = await api.put(`/api/admin/email/jobs/${id}`, data);
      return response.data as IEmailJobDocument;
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ['email-jobs'] });
      queryClient.invalidateQueries({ queryKey: ['email-job', variables.id] });
      // The preview renders the saved job, so a save makes it stale.
      queryClient.invalidateQueries({ queryKey: ['email-preview-for-user', variables.id] });
    },
  });
};

export const useStartEmailJob = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      const response = await api.post(`/api/admin/email/jobs/${id}/start`);
      return response.data;
    },
    onSuccess: (_, id) => {
      queryClient.invalidateQueries({ queryKey: ['email-jobs'] });
      queryClient.invalidateQueries({ queryKey: ['email-job', id] });
    },
  });
};

export const useCancelEmailJob = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      const response = await api.post(`/api/admin/email/jobs/${id}/cancel`);
      return response.data;
    },
    // A refused cancel usually means the row was stale (the send already finished), so refresh it either way.
    onSettled: (_, __, id) => {
      queryClient.invalidateQueries({ queryKey: ['email-jobs'] });
      queryClient.invalidateQueries({ queryKey: ['email-job', id] });
    },
  });
};

export const useScheduleEmailJob = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      id,
      scheduledAt,
      confirmRecipientCount,
    }: {
      id: string;
      scheduledAt: Date;
      confirmRecipientCount?: number;
    }) => {
      const response = await api.post(`/api/admin/email/jobs/${id}/schedule`, {
        scheduledAt: scheduledAt.toISOString(),
        confirmRecipientCount,
      });
      return response.data;
    },
    // Also on error: a 400 usually means another tab already moved the job out of draft.
    onSettled: (_data, _error, { id }) => {
      queryClient.invalidateQueries({ queryKey: ['email-jobs'] });
      queryClient.invalidateQueries({ queryKey: ['email-job', id] });
    },
  });
};

export const useCloneEmailJob = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      const response = await api.post(`/api/admin/email/jobs/${id}/clone`);
      return response.data as IEmailJobDocument;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['email-jobs'] });
    },
  });
};

const useEmailJobListWrite = <T>(path: (id: string) => string, method: 'post' | 'delete' = 'post') => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      const response = await api[method](path(id));
      return response.data as T;
    },
    // A refusal usually means the row was stale, so refresh it either way.
    onSettled: (_, __, id) => {
      queryClient.invalidateQueries({ queryKey: ['email-jobs'] });
      queryClient.invalidateQueries({ queryKey: ['email-job', id] });
    },
  });
};

export const useArchiveEmailJob = () =>
  useEmailJobListWrite<{ success: boolean; archivedAt: Date | null }>(id => `/api/admin/email/jobs/${id}/archive`);

export const useUnarchiveEmailJob = () =>
  useEmailJobListWrite<{ success: boolean; archivedAt: Date | null }>(id => `/api/admin/email/jobs/${id}/unarchive`);

export const useDeleteEmailJob = () =>
  useEmailJobListWrite<{ success: boolean }>(id => `/api/admin/email/jobs/${id}`, 'delete');

// ================== SEND (REUSABLE CAMPAIGNS) ==================

interface SendJobParams {
  id: string;
  userIds?: string[];
  testMode?: boolean;
  testRecipients?: string[];
  testSubjectIndicator?: boolean;
  recipientFilter?: EmailRecipientFilter;
  /** The recipient count the admin typed; required for a send outside the staff domains. */
  confirmRecipientCount?: number;
}

export const useSendEmailJob = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, ...params }: SendJobParams) => {
      const response = await api.post(`/api/admin/email/jobs/${id}/send`, params);
      return response.data;
    },
    onSuccess: (_, { id }) => {
      queryClient.invalidateQueries({ queryKey: ['email-jobs'] });
      queryClient.invalidateQueries({ queryKey: ['email-job', id] });
      queryClient.invalidateQueries({ queryKey: ['email-job-summary', id] });
      queryClient.invalidateQueries({ queryKey: ['email-job-history', id] });
    },
  });
};

/** Audience-free test: one [TEST] copy per address, or to the signed-in admin when none is given. */
export const useTestSendEmailJob = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, testRecipients }: { id: string; testRecipients?: string[] }) => {
      const response = await api.post<{ success: boolean; testRecipients: string[] }>(
        `/api/admin/email/jobs/${id}/test-send`,
        testRecipients?.length ? { testRecipients } : {}
      );
      return response.data;
    },
    onSuccess: (_, { id }) => {
      queryClient.invalidateQueries({ queryKey: ['email-jobs'] });
      queryClient.invalidateQueries({ queryKey: ['email-job', id] });
      queryClient.invalidateQueries({ queryKey: ['email-job-summary', id] });
      queryClient.invalidateQueries({ queryKey: ['email-job-history', id] });
    },
  });
};

// ================== JOB SUMMARY ==================

interface JobSummary {
  total: number;
  pending: number;
  processing: number;
  sent: number;
  failed: number;
  cancelled: number;
  bounced: number;
  complained: number;
  testEmails: {
    total: number;
    pending: number;
    processing: number;
    sent: number;
    failed: number;
    cancelled: number;
    bounced: number;
    complained: number;
  };
  jobMetrics: {
    recipientCount: number;
    overallStatus: EmailJobOverallStatus;
    lastSentAt?: Date;
    lastSentBy?: string;
    openedCount: number;
    clickedCount: number;
  };
}

export const useEmailJobSummary = (id: string, options?: { enabled?: boolean; refetchInterval?: number }) => {
  return useQuery<JobSummary>({
    queryKey: ['email-job-summary', id],
    queryFn: async () => {
      const response = await api.get(`/api/admin/email/jobs/${id}/summary`);
      return response.data;
    },
    enabled: options?.enabled !== false && !!id,
    refetchInterval: options?.refetchInterval ?? 5000, // Auto-refetch every 5 seconds
  });
};

// ================== JOB HISTORY (SEND ATTEMPTS) ==================

interface HistoryParams {
  page?: number;
  limit?: number;
  status?: string;
  search?: string;
  excludeTest?: boolean;
  startDate?: string;
  endDate?: string;
}

export const useEmailJobHistory = (id: string, params: HistoryParams = {}) => {
  return useQuery<PaginatedResponse<IEmailSendAttemptDocument>>({
    queryKey: ['email-job-history', id, params],
    queryFn: async () => {
      const queryParams: Record<string, string> = {
        page: String(params.page || 1),
        limit: String(params.limit || 10),
      };

      if (params.status && params.status !== 'all') {
        queryParams.status = params.status;
      }
      if (params.search) {
        queryParams.search = params.search;
      }
      if (params.excludeTest) {
        queryParams.excludeTest = 'true';
      }
      if (params.startDate) {
        queryParams.startDate = params.startDate;
      }
      if (params.endDate) {
        queryParams.endDate = params.endDate;
      }

      const response = await api.get(`/api/admin/email/jobs/${id}/analytics`, { params: queryParams });
      // Analytics endpoint returns attempts in the response
      return response.data.attempts || { data: [], meta: { currentPage: 1, totalPages: 0, total: 0 } };
    },
    enabled: !!id,
    // Keeps the current page on screen while the next one loads, but never another job's rows.
    placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[1] === id ? previous : undefined),
    refetchInterval: 5000, // Auto-refetch during active sends
  });
};

// ================== JOB RECIPIENTS ==================

interface RecipientWithStatus {
  id: string;
  email: string;
  name?: string;
  type: 'user' | 'subscriber' | 'direct';
  lastSentAt?: Date;
  sendCount: number;
}

interface RecipientsResponse {
  recipients: RecipientWithStatus[];
  meta: {
    currentPage: number;
    totalPages: number;
    total: number;
    totalEligible: number;
    totalAll: number;
  };
}

interface RecipientsParams {
  page?: number;
  limit?: number;
  search?: string;
}

export const useEmailJobRecipients = (id: string, params: RecipientsParams = {}) => {
  return useQuery<RecipientsResponse>({
    queryKey: ['email-job-recipients', id, params],
    queryFn: async () => {
      const response = await api.get(`/api/admin/email/jobs/${id}/recipients`, { params });
      return response.data;
    },
    enabled: !!id,
  });
};

// ================== PREVIEW FOR USER ==================

interface PreviewForUserParams {
  jobId: string;
  userId: string;
  type?: 'user' | 'subscriber';
}

export interface PreviewForUserResponse {
  subject: string;
  preheader: string;
  html: string;
  text: string;
  recipient: {
    id: string;
    email: string;
    name?: string;
    type: 'user' | 'subscriber';
  };
  /** {{bonusEndsAt}} / {{bonusClaimBy}} tokens no bonus on the campaign fills; sending is refused while any remain. */
  unresolvedTokens?: string[];
}

export const usePreviewForUser = (params: PreviewForUserParams | null) => {
  return useQuery<PreviewForUserResponse>({
    queryKey: ['email-preview-for-user', params?.jobId, params?.userId, params?.type],
    queryFn: async () => {
      if (!params) throw new Error('Missing params');
      const response = await api.get(`/api/admin/email/jobs/${params.jobId}/preview-for-user`, {
        params: { userId: params.userId, type: params.type || 'user' },
      });
      return response.data;
    },
    enabled: !!params?.jobId && !!params?.userId,
  });
};

// ================== CANCEL PENDING EMAILS ==================

interface CancelParams {
  jobId: string;
  recipientIds?: string[];
}

export const useCancelPendingEmails = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ jobId, recipientIds }: CancelParams) => {
      const response = await api.post(`/api/admin/email/jobs/${jobId}/cancel`, { recipientIds });
      return response.data;
    },
    onSuccess: (_, { jobId }) => {
      queryClient.invalidateQueries({ queryKey: ['email-jobs'] });
      queryClient.invalidateQueries({ queryKey: ['email-job', jobId] });
      queryClient.invalidateQueries({ queryKey: ['email-job-summary', jobId] });
      queryClient.invalidateQueries({ queryKey: ['email-job-history', jobId] });
    },
  });
};

// ================== ANALYTICS ==================

interface JobAnalytics {
  job: {
    id: string;
    name: string;
    status: EmailJobStatus;
    recipientCount: number;
    sentCount: number;
    failedCount: number;
    openedCount: number;
    clickedCount: number;
    openRate: string;
    clickRate: string;
    failureRate: string;
    startedAt?: Date;
    completedAt?: Date;
  };
  attempts: PaginatedResponse<{
    id: string;
    recipientEmail: string;
    status: EmailSendStatus;
    sentAt?: Date;
    openedAt?: Date;
    clickedAt?: Date;
    errorMessage?: string;
  }>;
}

interface GetAnalyticsParams {
  page?: number;
  limit?: number;
  status?: EmailSendStatus;
}

export const useEmailJobAnalytics = (id: string, params: GetAnalyticsParams = {}) => {
  return useQuery<JobAnalytics>({
    queryKey: ['email-job-analytics', id, params],
    queryFn: async () => {
      const response = await api.get(`/api/admin/email/jobs/${id}/analytics`, { params });
      return response.data;
    },
    enabled: !!id,
    refetchInterval: 5000, // Refetch every 5 seconds for real-time updates
  });
};

// ================== RECIPIENT PREVIEW ==================

interface PreviewRecipient {
  id: string;
  email: string;
  name?: string;
  type: 'user' | 'subscriber' | 'direct';
}

interface RecipientPreviewResponse {
  totalCount: number;
  eligibleCount: number;
  excludedCount: number;
  recipients: PreviewRecipient[];
  hasMore: boolean;
  /** Every address is on a staff domain, so a send skips the typed recipient-count confirmation. */
  internalOnly: boolean;
}

interface PreviewRecipientsParams {
  recipientFilter?: CreateJobData['recipientFilter'];
  category: string;
}

export const usePreviewRecipients = () => {
  return useMutation<RecipientPreviewResponse, Error, PreviewRecipientsParams>({
    mutationFn: async ({ recipientFilter, category }) => {
      const response = await api.post('/api/admin/email/jobs/preview-recipients', {
        recipientFilter,
        category,
      });
      return response.data;
    },
  });
};

/** A segment's live eligible count, from the same resolver and unsubscribe filter the send uses. */
export const useAudienceSegmentCount = (segment: EmailAudienceSegment, category?: string) => {
  return useQuery<RecipientPreviewResponse, Error>({
    queryKey: ['email-audience-count', segment, category ?? null],
    // The preview drops the category's unsubscribes, so it needs one (a template) to count.
    enabled: Boolean(category),
    queryFn: async () => {
      const response = await api.post('/api/admin/email/jobs/preview-recipients', {
        recipientFilter: { segment },
        category,
      });
      return response.data;
    },
    retry: false,
    // Each fetch scans the whole segment server-side, so remounts and refocuses reuse the count.
    staleTime: 5 * 60 * 1000,
  });
};

// ================== WHAT'S NEW CONTENT ==================

interface WhatsNewContentResponse {
  html: string;
  count: number;
  modals: Array<{
    id: string;
    title: string;
    subtitle?: string;
    createdAt: string;
  }>;
}

interface FetchWhatsNewParams {
  days?: number;
  ids?: string[]; // Specific modal IDs to fetch
}

export const useFetchWhatsNewContent = () => {
  return useMutation<WhatsNewContentResponse, Error, FetchWhatsNewParams>({
    mutationFn: async ({ days = 7, ids }) => {
      const params: Record<string, string> = {};

      if (ids && ids.length > 0) {
        params.ids = ids.join(',');
      } else {
        params.days = String(days);
      }

      const response = await api.get('/api/admin/email/whats-new-content', {
        params,
      });
      return response.data;
    },
  });
};

// ================== AUDIENCE CENSUS ==================

/** Response of GET /api/admin/email/census (packages/server-utils/src/email/audienceCensus.ts). */
export interface AudienceCensus {
  total: number;
  buckets: {
    noEmail: number;
    banned: number;
    syntheticOrSystem: number;
    internal: number;
    clientOrg: number;
    neverLoggedIn: number;
    loggedIn: number;
  };
  activeUsers: number;
  mailable: number;
  category: EmailCategory;
}

export const useAudienceCensus = (category: EmailCategory = EmailCategory.PRODUCT_UPDATE) => {
  return useQuery<AudienceCensus>({
    queryKey: ['email-audience-census', category],
    queryFn: async () => {
      const response = await api.get('/api/admin/email/census', { params: { category } });
      return response.data;
    },
    // The census scans every user; refetch on a deliberate reload, not every tab mount or focus.
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
};

import { api } from '@client/app/contexts/ApiContext';
import { FEEDBACK_LIST_MAX_LIMIT } from '@bike4mind/common';
import type {
  IFeedbackDocument,
  CreateFeedbackResponse,
  FeedbackRollupResponse,
  UpdateFeedbackStatusRequest,
  UpdateFeedbackStatusResponse,
  FeedbackHistoryPage,
  FeedbackReporterSummary,
  FeedbackRoutingConfigResponse,
  FeedbackRoutingRuleInput,
  FeedbackRoutingTeamInput,
} from '@bike4mind/common';
import type {
  FeedbackListParams,
  FeedbackListResponse,
  IExtendedFeedbackDocument,
} from '@client/app/components/admin/Feedback/types';
import type { FeedbackTrends } from '@client/app/components/admin/Feedback/feedbackTrends';

/**
 * Hard ceiling on rows a CSV export will page through. The export has to cover every row matching
 * the current filters, not just the page on screen, but it must not be able to walk an unbounded
 * collection either - so it stops here and reports the truncation rather than quietly emitting a
 * partial file.
 */
export const FEEDBACK_EXPORT_MAX_ROWS = 5000;

export const getFeedbackTrendsFromServer = async (): Promise<FeedbackTrends> => {
  const response = await api.get<FeedbackTrends>('/api/admin/feedback-trends');
  return response.data;
};

export const getFeedbackFromServer = async (params: FeedbackListParams): Promise<FeedbackListResponse> => {
  const response = await api.get<FeedbackListResponse>('/api/feedback', { params });
  return response.data;
};

/**
 * Pages through every report matching `filters` for the CSV export, up to FEEDBACK_EXPORT_MAX_ROWS.
 * `truncated` tells the caller the file is short so it can say so; an export that silently drops
 * rows past the cap would read as a complete one.
 */
export const getAllFeedbackForExport = async (
  filters: Omit<FeedbackListParams, 'page' | 'limit'>
): Promise<{ items: IExtendedFeedbackDocument[]; truncated: boolean }> => {
  const items: IExtendedFeedbackDocument[] = [];
  let page = 1;

  for (;;) {
    const response = await getFeedbackFromServer({ ...filters, page, limit: FEEDBACK_LIST_MAX_LIMIT });
    items.push(...response.items);

    const exhausted = items.length >= response.total || response.items.length === 0;
    if (exhausted) return { items, truncated: false };
    if (items.length >= FEEDBACK_EXPORT_MAX_ROWS) {
      return { items: items.slice(0, FEEDBACK_EXPORT_MAX_ROWS), truncated: true };
    }
    page += 1;
  }
};

/**
 * Counts of the caller's own reports over a date window. There is deliberately no `userId` param:
 * the endpoint derives the principal from the session, and sending one would be both ignored and
 * misleading about who this read is scoped to.
 */
export const getFeedbackRollupFromServer = async (params: {
  from: string;
  to: string;
}): Promise<FeedbackRollupResponse> => {
  const response = await api.get<FeedbackRollupResponse>('/api/feedback/rollup', { params });
  return response.data;
};

export const createFeedbackOnServer = async (
  feedbackData: Partial<IFeedbackDocument>
): Promise<CreateFeedbackResponse> => {
  const response = await api.post<CreateFeedbackResponse>('/api/feedback', feedbackData);
  return response.data;
};

/** Admin triage: status only, audited server-side against the acting admin. */
export const updateFeedbackStatusOnServer = async (
  feedbackId: string,
  body: UpdateFeedbackStatusRequest
): Promise<UpdateFeedbackStatusResponse> => {
  const response = await api.patch<UpdateFeedbackStatusResponse>(
    `/api/admin/feedback/${encodeURIComponent(feedbackId)}/status`,
    body
  );
  return response.data;
};

/** `reason` is required when deleting someone else's report (an admin delete); a reporter retracting their own omits it. */
export const deleteFeedbackFromServer = async (
  feedbackId: string,
  reason?: string
): Promise<{ msg: string } | null> => {
  const response = await api.delete(`/api/feedback/${encodeURIComponent(feedbackId)}/delete`, {
    ...(reason !== undefined ? { data: { reason } } : {}),
  });
  return response.data;
};

export const getFeedbackByIdFromServer = async (feedbackId: string): Promise<IExtendedFeedbackDocument | null> => {
  const response = await api.get<IExtendedFeedbackDocument | null>(
    `/api/feedback/${encodeURIComponent(feedbackId)}/read`
  );
  return response.data;
};

export const getFeedbackHistoryFromServer = async (id: string, cursor?: string): Promise<FeedbackHistoryPage> => {
  const response = await api.get<FeedbackHistoryPage>(`/api/admin/feedback/${encodeURIComponent(id)}/history`, {
    params: { cursor },
  });
  return response.data;
};

export const getFeedbackReporterSummaryFromServer = async (id: string): Promise<FeedbackReporterSummary> => {
  const response = await api.get<FeedbackReporterSummary>(`/api/admin/feedback/${encodeURIComponent(id)}/reporter`);
  return response.data;
};

export const addFeedbackNoteOnServer = async (id: string, note: string): Promise<void> => {
  await api.post(`/api/admin/feedback/${encodeURIComponent(id)}/history`, { note });
};

export const updateFeedbackAssigneeOnServer = async (id: string, assigneeId: string): Promise<void> => {
  await api.patch(`/api/admin/feedback/${encodeURIComponent(id)}/assignee`, { assigneeId });
};

export const getFeedbackRoutingFromServer = async (): Promise<FeedbackRoutingConfigResponse> =>
  (await api.get<FeedbackRoutingConfigResponse>('/api/admin/feedback/routing')).data;

export type FeedbackRoutingSave =
  | { kind: 'team'; id?: string; data: FeedbackRoutingTeamInput }
  | { kind: 'rule'; id?: string; data: FeedbackRoutingRuleInput };

export const saveFeedbackRoutingOnServer = async (body: FeedbackRoutingSave): Promise<FeedbackRoutingConfigResponse> =>
  (await api.post<FeedbackRoutingConfigResponse>('/api/admin/feedback/routing', body)).data;

export const deleteFeedbackRoutingOnServer = async (
  kind: 'team' | 'rule',
  id: string
): Promise<FeedbackRoutingConfigResponse> =>
  (await api.delete<FeedbackRoutingConfigResponse>('/api/admin/feedback/routing', { params: { kind, id } })).data;

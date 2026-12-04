import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { api } from '@client/app/contexts/ApiContext';
import { isStepUpCancelled } from '@client/app/utils/stepUpInterceptor';
import { getErrorMessage } from '@client/app/utils/error';
import type {
  ComponentImpact,
  ComponentMonitoring,
  ComponentState,
  ComponentVisibility,
  DisplayState,
  IncidentClassification,
  IncidentKind,
  IncidentSource,
  IncidentStatus,
  OverallImpact,
  TextIssue,
} from '@bike4mind/common/status';
import { adminActionCountsQueryKey } from './adminActionCounts';

const BASE = '/api/admin/status-page';

/** Every status read and the writes that invalidate them share this prefix. */
export const statusPageQueryKey = ['admin', 'status-page'] as const;

type Iso = string;

export interface StatusOverview {
  generatedAt: Iso;
  tickMode: string;
  run: {
    seq: number;
    probesAsOf: Iso | null;
    trigger: 'scheduled' | 'manual' | null;
    lastFinishedAt: Iso | null;
    lastError: string | null;
    probeWarnings: string[];
    publishWarnings: string[];
  } | null;
  published: { seq: number; generatedAt: Iso; publishedAt: Iso | null; error: string | null } | null;
  incidents: { active: number; drafts: number; autoDrafts: number; scheduledMaintenance: number };
  components: { total: number; byVisibility: Record<string, number>; byMonitoring: Record<string, number> };
  overrides: StatusOverrideRow[];
}

export interface StatusOverrideRow {
  componentKey: string;
  kind: 'pin' | 'suppress';
  state?: ComponentState;
  from: Iso;
  to: Iso;
  reason: string;
  actorId: string;
  clearedAt?: Iso;
  clearedBy?: string;
}

export interface StatusProbeSummary {
  probeKey: string;
  state: DisplayState;
  fails: number;
  degradeds: number;
  passes: number;
  lastResultAt: Iso;
  lastChangeAt: Iso;
  lastErrorClass: string | null;
}

export interface StatusComponentRow {
  key: string;
  publicSlug: string;
  name: string;
  description?: string;
  group: string;
  order: number;
  visibility: ComponentVisibility;
  monitoring: ComponentMonitoring;
  hysteresis?: { fail: number; recover: number };
  probeKeys: string[];
  retiredAt?: Iso;
  version: number;
  probes: StatusProbeSummary[];
  overrides: StatusOverrideRow[];
}

export interface StatusIncidentUpdate {
  updateId: string;
  at: Iso;
  status: IncidentStatus;
  body: string;
  authorId: string;
  editedAt?: Iso;
}

export interface StatusIncidentRow {
  publicId: string;
  kind: IncidentKind;
  published: boolean;
  source: IncidentSource;
  classification: IncidentClassification;
  title: string;
  status: IncidentStatus;
  impact: OverallImpact;
  components: { componentKey: string; impact: ComponentImpact; slug?: string | null }[];
  startedAt: Iso;
  resolvedAt?: Iso;
  scheduledStartAt?: Iso;
  scheduledEndAt?: Iso;
  firstPublishedAt?: Iso;
  detectedAt?: Iso;
  postmortemDueAt?: Iso;
  plannedMessages?: { start?: string; end?: string };
  retracted?: { at: Iso; by: string; reason: string };
  postmortem?: { url?: string; body?: string; publishedAt?: Iso };
  updates?: StatusIncidentUpdate[];
  internalNotes?: { at: Iso; authorId: string; body: string }[];
  version: number;
  updatedAt: Iso;
}

export type StatusIncidentListState = 'all' | 'draft' | 'active' | 'scheduled' | 'resolved' | 'retracted';

export interface StatusProbeResultRow {
  probeKey: string;
  at: Iso;
  outcome: string;
  latencyMs?: number;
  statusCode?: number;
  errorClass?: string;
  errorDetail?: string;
}

export interface StatusPreviewFile {
  key: string;
  kind: string;
  change: 'new' | 'changed' | 'unchanged';
  body: string;
}

export interface StatusPreview {
  generatedAt: Iso;
  files: StatusPreviewFile[];
  deleteKeys: string[];
  warnings: string[];
}

export const useStatusOverview = () =>
  useQuery({
    queryKey: [...statusPageQueryKey, 'overview'],
    queryFn: async () => (await api.get<StatusOverview>(`${BASE}/overview`)).data,
    refetchInterval: 30_000,
  });

export const useStatusComponents = () =>
  useQuery({
    queryKey: [...statusPageQueryKey, 'components'],
    queryFn: async () => (await api.get<{ components: StatusComponentRow[] }>(`${BASE}/components`)).data.components,
    refetchInterval: 30_000,
  });

export const useStatusComponentDetail = (slug: string | undefined) =>
  useQuery({
    queryKey: [...statusPageQueryKey, 'component', slug],
    queryFn: async () =>
      (
        await api.get<{
          component: StatusComponentRow;
          probes: StatusProbeSummary[];
          overrides: StatusOverrideRow[];
          corrections: { from: Iso; to: Iso; treatAs: string; reason: string; actorId: string }[];
        }>(`${BASE}/components/${encodeURIComponent(slug as string)}`)
      ).data,
    enabled: slug !== undefined,
  });

export const useStatusProbe = (probeKey: string | undefined) =>
  useQuery({
    queryKey: [...statusPageQueryKey, 'probe', probeKey],
    queryFn: async () =>
      (
        await api.get<{ state: StatusProbeSummary | null; results: StatusProbeResultRow[] }>(
          `${BASE}/probes/${encodeURIComponent(probeKey as string)}`
        )
      ).data,
    enabled: probeKey !== undefined,
  });

export const useStatusIncidents = (state: StatusIncidentListState) =>
  useQuery({
    queryKey: [...statusPageQueryKey, 'incidents', state],
    queryFn: async () =>
      (await api.get<{ incidents: StatusIncidentRow[] }>(`${BASE}/incidents`, { params: { state, limit: 100 } })).data
        .incidents,
  });

/** The incident plus the slugs of its affected components, which the incident row itself does not carry. */
export interface StatusIncidentDetail {
  incident: StatusIncidentRow;
  components: { componentKey: string; impact: string; slug: string }[];
}

export const useStatusIncident = (id: string | undefined) =>
  useQuery({
    queryKey: [...statusPageQueryKey, 'incident', id],
    queryFn: async () => (await api.get<StatusIncidentDetail>(`${BASE}/incidents/${id}`)).data,
    enabled: id !== undefined,
  });

export const useStatusPreview = () =>
  useQuery({
    queryKey: [...statusPageQueryKey, 'preview'],
    queryFn: async () => (await api.get<StatusPreview>(`${BASE}/preview`)).data,
    staleTime: 0,
  });

export interface StatusWriteRequest {
  method: 'POST' | 'PATCH' | 'DELETE';
  /** Path under the status-page API, starting with a slash. */
  path: string;
  body?: Record<string, unknown>;
}

/** What a public-output write answers: `published` is absent for a draft that never reaches a public file. */
export interface StatusWriteResponse {
  published?: boolean;
  error?: string;
  incident?: StatusIncidentRow;
  [key: string]: unknown;
}

/** One mutation for every status write; each success refreshes the reads and the sidebar badge. */
export function useStatusWrite() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ method, path, body }: StatusWriteRequest): Promise<StatusWriteResponse> => {
      const url = `${BASE}${path}`;
      if (method === 'DELETE') return (await api.delete<StatusWriteResponse>(url, { data: body })).data;
      if (method === 'PATCH') return (await api.patch<StatusWriteResponse>(url, body)).data;
      return (await api.post<StatusWriteResponse>(url, body)).data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: statusPageQueryKey });
      void queryClient.invalidateQueries({ queryKey: adminActionCountsQueryKey });
    },
    onError: error => {
      if (isAxiosError(error) && error.response?.status === 409) {
        void queryClient.invalidateQueries({ queryKey: statusPageQueryKey });
      }
    },
  });
}

export type StatusWriteFailure =
  | { kind: 'cancelled' }
  | { kind: 'stale'; message: string; current?: StatusIncidentRow }
  | { kind: 'text_invalid'; message: string; field?: string; issues: TextIssue[] }
  | { kind: 'text_warnings'; message: string; field?: string; warnings: TextIssue[] }
  | { kind: 'other'; message: string };

/** Sorts a failed write into what the caller does next: stay silent, reload, show text issues, or show the message. */
export function classifyStatusWriteError(error: unknown): StatusWriteFailure {
  if (isStepUpCancelled(error)) return { kind: 'cancelled' };
  const body = isAxiosError(error) ? (error.response?.data as Record<string, unknown> | undefined) : undefined;
  const message = getErrorMessage(error);
  if (isAxiosError(error) && error.response?.status === 409) {
    const current = body?.current;
    return {
      kind: 'stale',
      message,
      current: current && typeof current === 'object' ? (current as StatusIncidentRow) : undefined,
    };
  }
  if (body?.code === 'status_text_invalid') {
    return {
      kind: 'text_invalid',
      message,
      field: typeof body.field === 'string' ? body.field : undefined,
      issues: Array.isArray(body.issues) ? (body.issues as TextIssue[]) : [],
    };
  }
  if (body?.code === 'status_text_warnings') {
    return {
      kind: 'text_warnings',
      message,
      field: typeof body.field === 'string' ? body.field : undefined,
      warnings: Array.isArray(body.warnings) ? (body.warnings as TextIssue[]) : [],
    };
  }
  return { kind: 'other', message };
}

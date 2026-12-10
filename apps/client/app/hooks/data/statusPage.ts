import { isAxiosError } from 'axios';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ComponentImpact,
  ComponentState,
  DisplayState,
  IncidentKind,
  OverallImpact,
  ProductHosting,
  ProductMonitoring,
  StatusComponentDoc,
  StatusIncidentDoc,
  StatusProductDoc,
} from '@bike4mind/common/status';
import { api } from '@client/app/contexts/ApiContext';

const BASE = '/api/admin/status-page';

/** Every status page read shares this prefix, so one write refreshes the whole tab. */
export const STATUS_PAGE_QUERY_KEY = ['admin-status-page'] as const;

/** A document as it arrives over JSON: dates are ISO strings. */
export type Serialized<T> = T extends Date
  ? string
  : T extends readonly (infer U)[]
    ? Serialized<U>[]
    : T extends object
      ? { [K in keyof T]: Serialized<T[K]> }
      : T;

export type StatusIncident = Omit<Serialized<StatusIncidentDoc>, 'updates' | 'internalNotes'> &
  Partial<Pick<Serialized<StatusIncidentDoc>, 'updates' | 'internalNotes'>>;
export type StatusIncidentUpdate = Serialized<StatusIncidentDoc['updates'][number]>;

export type StatusOverride = {
  componentKey: string;
  kind: 'pin' | 'suppress';
  state?: ComponentState;
  from: string;
  to: string;
  reason: string;
  clearedAt?: string;
};

export type StatusProbe = {
  probeKey: string;
  state: DisplayState;
  fails: number;
  degradeds: number;
  passes: number;
  lastResultAt?: string;
  lastChangeAt?: string;
  lastErrorClass: string | null;
};

export type StatusComponentRow = Serialized<StatusComponentDoc> & {
  version: number;
  probes: StatusProbe[];
  overrides: StatusOverride[];
};

export type StatusOverview = {
  generatedAt: string;
  tickMode: string;
  run: {
    seq: number;
    probesAsOf: string | null;
    lastFinishedAt: string | null;
    lastError: string | null;
    probeWarnings: string[];
    publishWarnings: string[];
  } | null;
  published: { seq: number; generatedAt: string; publishedAt: string | null; error: string | null } | null;
  incidents: { active: number; drafts: number; autoDrafts: number; scheduledMaintenance: number };
  components: { total: number; byVisibility: Record<string, number>; byMonitoring: Record<string, number> };
  overrides: StatusOverride[];
};

export const INCIDENT_LIST_STATES = ['active', 'draft', 'scheduled', 'resolved', 'retracted', 'all'] as const;
export type IncidentListState = (typeof INCIDENT_LIST_STATES)[number];

/** Set on a response to a write that changed public output; absent for a draft-only write. */
export type PublishOutcome = { published?: boolean; error?: 'busy' | 'failed' };
export type IncidentWriteResult = { incident: StatusIncident } & PublishOutcome;
export type ComponentWriteResult = { component: StatusComponentRow } & PublishOutcome;

export type IncidentComponentInput = { slug: string; impact: ComponentImpact };

export type IncidentDraftInput = {
  kind: IncidentKind;
  title: string;
  body: string;
  impact?: OverallImpact;
  components: IncidentComponentInput[];
  acknowledgedWarnings?: string[];
};

export type IncidentAction =
  | { kind: 'publish'; acknowledgedWarnings?: string[] }
  | {
      kind: 'update';
      status: 'investigating' | 'identified' | 'monitoring' | 'scheduled';
      body: string;
      impact?: OverallImpact;
      acknowledgedWarnings?: string[];
    }
  | { kind: 'resolve'; body: string; outcome?: 'completed' | 'cancelled'; acknowledgedWarnings?: string[] }
  | { kind: 'reopen'; body: string; acknowledgedWarnings?: string[] }
  | { kind: 'note'; body: string }
  | { kind: 'retract'; reason: string };

export type ComponentOverrideInput =
  | { kind: 'pin'; state: ComponentState; durationMinutes: number; reason: string }
  | { kind: 'suppress'; durationMinutes: number; reason: string };

export function useStatusOverview() {
  return useQuery({
    queryKey: [...STATUS_PAGE_QUERY_KEY, 'overview'],
    queryFn: async () => (await api.get<StatusOverview>(`${BASE}/overview`)).data,
    refetchInterval: 60_000,
  });
}

export function useStatusIncidents(state: IncidentListState) {
  return useQuery({
    queryKey: [...STATUS_PAGE_QUERY_KEY, 'incidents', state],
    queryFn: async () =>
      (await api.get<{ incidents: StatusIncident[] }>(`${BASE}/incidents`, { params: { state, limit: 50 } })).data,
    refetchInterval: 60_000,
  });
}

export type StatusIncidentDetail = {
  incident: StatusIncident;
  components: { componentKey: string; impact: ComponentImpact; slug: string | null; name: string | null }[];
};

export function useStatusIncident(publicId: string | null) {
  return useQuery({
    queryKey: [...STATUS_PAGE_QUERY_KEY, 'incident', publicId],
    queryFn: async () => (await api.get<StatusIncidentDetail>(`${BASE}/incidents/${publicId}`)).data,
    enabled: !!publicId,
  });
}

export type OpsSection<T> = { items: T[]; error?: string; notConfigured?: true };

export type OpsQueueSignal = {
  label: string;
  displayName: string;
  application: string;
  deployed: boolean;
  deadLetters: number | null;
  oldestAgeSec: number | null;
};

export type OpsEcsService = {
  label: string;
  running: number | null;
  desired: number | null;
  pending: number | null;
  rolloutState: string | null;
  missing?: true;
};

export type OpsBreaker = {
  name: string;
  scope: 'integration' | 'instance';
  state: 'closed' | 'open' | 'half_open';
  mode: 'auto' | 'force_block' | 'force_open' | null;
  detail: string | null;
};

export type OpsAlarm = { name: string; since: string };

export type OpsCronFreshness = {
  name: string;
  status: 'fresh' | 'stale' | 'failing' | 'never_ran';
  intervalSec: number;
  lastStartedAt: string | null;
  lastSucceededAt: string | null;
  lastFailedAt: string | null;
  lastErrorClass: string | null;
};

export type OpsExternalTransition = { at: string; state: 'up' | 'down' | 'unknown' };

export type OpsExternalNow = {
  reading: 'up' | 'down' | 'unknown';
  checkedAt: string | null;
  since: string | null;
  webAppState: 'operational' | 'degraded' | 'partial_outage' | 'major_outage' | 'unknown' | null;
  disagrees: boolean;
  error?: string;
};

export type StatusOpsSignals = {
  generatedAt: string;
  queues: OpsSection<OpsQueueSignal>;
  ecs: OpsSection<OpsEcsService>;
  breakers: OpsSection<OpsBreaker>;
  alarms: OpsSection<OpsAlarm> & { total: number | null };
  crons: OpsSection<OpsCronFreshness>;
  external: OpsSection<OpsExternalTransition>;
  externalNow: OpsExternalNow;
};

/** Billed CloudWatch reads behind it, so it loads only while the view is open. */
export function useStatusOpsSignals(enabled: boolean) {
  return useQuery({
    queryKey: [...STATUS_PAGE_QUERY_KEY, 'ops-signals'],
    queryFn: async () => (await api.get<StatusOpsSignals>(`${BASE}/ops-signals`)).data,
    enabled,
    refetchInterval: enabled ? 60_000 : false,
  });
}

export type DatabaseSection<T> = { value: T | null; error?: string };

export type DatabaseMember = {
  host: string;
  role: 'primary' | 'secondary' | 'passive' | 'arbiter' | 'router' | 'standalone';
};

export type DatabaseDriverCheck = {
  key: string;
  label: string;
  state: 'pass' | 'warn' | 'fail' | 'info';
  detail: string;
};

export type DatabaseAtlasState =
  'not_configured' | 'pending' | 'ok' | 'access_denied' | 'rate_limited' | 'cluster_not_found' | 'unavailable';

export type DatabaseAtlasMember = {
  host: string;
  role: 'primary' | 'secondary' | 'arbiter' | 'router' | 'config' | 'standalone' | 'other';
  version: string | null;
};

export type DatabaseAtlasMetric = {
  key: 'cpu' | 'connections' | 'queries' | 'memory';
  label: string;
  value: number | null;
  units: string | null;
  at: string | null;
};

export type DatabaseAtlasAlert = { id: string; eventType: string; metric: string | null; createdAt: string | null };

export type DatabaseAtlasView = {
  state: DatabaseAtlasState;
  fetchedAt: string | null;
  stale: boolean;
  detail?: string;
  cluster: {
    name: string;
    state: string | null;
    paused: boolean;
    version: string | null;
    tier: string | null;
    clusterType: string | null;
  } | null;
  members: DatabaseAtlasMember[];
  metrics: DatabaseSection<DatabaseAtlasMetric[]>;
  alerts: DatabaseSection<DatabaseAtlasAlert[]>;
  backup: DatabaseSection<{ latestAt: string | null; status: string | null; type: string | null }>;
  previewDatabases: DatabaseSection<string[]> | null;
};

export type StatusDatabaseView = {
  generatedAt: string;
  connected: boolean;
  hosting: 'mongodb_cloud' | 'self_managed';
  ping: DatabaseSection<{ samplesMs: number[]; medianMs: number }>;
  topology: DatabaseSection<{
    kind: 'replica_set' | 'sharded' | 'standalone' | 'load_balanced';
    setName: string | null;
    primary: string | null;
    members: DatabaseMember[];
  }>;
  size: DatabaseSection<{
    name: string;
    collections: number | null;
    objects: number | null;
    dataSize: number | null;
    storageSize: number | null;
    indexSize: number | null;
    totalSize: number | null;
  }>;
  driver: {
    name: string;
    version: string | null;
    odmVersion: string;
    serverVersion: string | null;
    srv: boolean;
    tls: boolean;
    retryWrites: boolean;
    retryReads: boolean;
    readPreference: string;
    writeConcern: string | null;
    minPoolSize: number;
    maxPoolSize: number;
    serverSelectionTimeoutMS: number;
    compressors: string[];
  } | null;
  checks: DatabaseDriverCheck[];
  /** Absent from servers older than the Atlas adapter. */
  atlas?: DatabaseAtlasView;
};

/** Runs live database commands, so it loads only while the view is open. */
export function useStatusDatabase(enabled: boolean) {
  return useQuery({
    queryKey: [...STATUS_PAGE_QUERY_KEY, 'database'],
    queryFn: async () => (await api.get<StatusDatabaseView>(`${BASE}/database`)).data,
    enabled,
    refetchInterval: enabled ? 60_000 : false,
  });
}

/** Egress is absent for a reader without status:manage: the server strips it. */
export type StatusProduct = Serialized<StatusProductDoc> & { version: number };
export type StatusProductRow = StatusProduct & { dependsOnSlugs: (string | null)[] };

export type StatusProductAlert = { id: string; rule: string; openedAt: string; lastNotifiedAt: string | null };

export type StatusProductProbeResult = {
  siteKey: string;
  probeKey: string;
  result: {
    at: string;
    tier: string;
    outcome: string;
    latencyMs: number | null;
    statusCode: number | null;
    errorClass: string | null;
    errorDetail: string | null;
  } | null;
};

export type StatusProductDetail = {
  product: StatusProduct;
  dependsOn: { componentKey: string; slug: string | null }[];
  openAlerts: StatusProductAlert[];
  lastCheck: {
    tickFinishedAt: string | null;
    /** The product's own `product:<key>` check; null unless the product is probed. */
    product: { probeKey: string; result: StatusProductProbeResult['result'] } | null;
    results: StatusProductProbeResult[];
  };
};

export type ProductSiteInput = {
  key: string;
  publicSlug: string;
  name: string;
  url: string;
  order: number;
  probeKeys?: string[];
  retired?: boolean;
};

export type ProductFields = {
  publicSlug: string;
  name: string;
  description?: string;
  homepageUrl?: string;
  order?: number;
  hosting: ProductHosting;
  monitoring: ProductMonitoring;
  dependsOn?: string[];
  sites?: ProductSiteInput[];
  /** The live status domains; a stored host left out is kept as removed until it stops redirecting. */
  statusDomains?: string[];
  linkedClientId?: string;
  contactEmail?: string;
  internalNotes?: string;
  acknowledgedWarnings?: string[];
};

export type ProductEgressInput = { checkUrl: string; allowedHosts: string[]; credentialRef?: string };

export type ProductWriteResult = { product: StatusProduct };

export function useStatusProducts(enabled: boolean) {
  return useQuery({
    queryKey: [...STATUS_PAGE_QUERY_KEY, 'products'],
    queryFn: async () => (await api.get<{ products: StatusProductRow[] }>(`${BASE}/products`)).data,
    enabled,
    refetchInterval: enabled ? 60_000 : false,
  });
}

export function useStatusProduct(key: string | null) {
  return useQuery({
    queryKey: [...STATUS_PAGE_QUERY_KEY, 'product', key],
    queryFn: async () => (await api.get<StatusProductDetail>(`${BASE}/products/${key}`)).data,
    enabled: !!key,
    refetchInterval: key ? 60_000 : false,
  });
}

export function useStatusComponents() {
  return useQuery({
    queryKey: [...STATUS_PAGE_QUERY_KEY, 'components'],
    queryFn: async () => (await api.get<{ components: StatusComponentRow[] }>(`${BASE}/components`)).data,
    refetchInterval: 60_000,
  });
}

function useStatusMutation<Vars, Result>(mutationFn: (vars: Vars) => Promise<Result>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSettled: () => queryClient.invalidateQueries({ queryKey: STATUS_PAGE_QUERY_KEY }),
  });
}

export function useCreateIncidentDraft() {
  return useStatusMutation(
    async (input: IncidentDraftInput) => (await api.post<{ incident: StatusIncident }>(`${BASE}/incidents`, input)).data
  );
}

export function useIncidentAction() {
  return useStatusMutation(
    async ({ publicId, version, action }: { publicId: string; version: number; action: IncidentAction }) => {
      const url = `${BASE}/incidents/${publicId}`;
      const { kind, ...body } = action;
      switch (kind) {
        case 'publish':
          return (await api.post<IncidentWriteResult>(`${url}/publish`, { version, ...body })).data;
        case 'update':
          return (await api.post<IncidentWriteResult>(`${url}/updates`, { version, ...body })).data;
        case 'resolve':
          return (await api.post<IncidentWriteResult>(`${url}/resolve`, { version, ...body })).data;
        case 'reopen':
          return (await api.post<IncidentWriteResult>(`${url}/reopen`, { version, ...body })).data;
        // Notes carry no version: they never reach public output, so they cannot go stale.
        case 'note':
          return (await api.post<IncidentWriteResult>(`${url}/notes`, body)).data;
        case 'retract':
          return (await api.post<IncidentWriteResult>(`${url}/retract`, { version, ...body })).data;
      }
    }
  );
}

export function useSetComponentOverride() {
  return useStatusMutation(
    async ({ slug, version, input }: { slug: string; version: number; input: ComponentOverrideInput }) =>
      (await api.post<ComponentWriteResult>(`${BASE}/components/${slug}/override`, { version, ...input })).data
  );
}

export function useClearComponentOverride() {
  return useStatusMutation(
    async ({ slug, version, reason }: { slug: string; version: number; reason: string }) =>
      (await api.delete<ComponentWriteResult>(`${BASE}/components/${slug}/override`, { data: { version, reason } }))
        .data
  );
}

export function useCreateProduct() {
  return useStatusMutation(
    async (input: ProductFields & { key: string }) =>
      (await api.post<ProductWriteResult>(`${BASE}/products`, input)).data
  );
}

export function useEditProduct() {
  return useStatusMutation(
    async ({
      key,
      version,
      reason,
      fields,
    }: {
      key: string;
      version: number;
      reason: string;
      fields: Partial<ProductFields>;
    }) => (await api.patch<ProductWriteResult>(`${BASE}/products/${key}`, { version, reason, ...fields })).data
  );
}

export function usePublishProduct() {
  return useStatusMutation(
    async ({ key, version }: { key: string; version: number }) =>
      (await api.post<ProductWriteResult>(`${BASE}/products/${key}/publish`, { version })).data
  );
}

export function useRetireProduct() {
  return useStatusMutation(
    async ({ key, version, reason }: { key: string; version: number; reason: string }) =>
      (await api.delete<ProductWriteResult>(`${BASE}/products/${key}`, { data: { version, reason } })).data
  );
}

/** Full admin only; the route also asks for a recent step-up. */
export function useSetProductEgress() {
  return useStatusMutation(
    async ({
      key,
      version,
      reason,
      egress,
    }: {
      key: string;
      version: number;
      reason: string;
      egress: ProductEgressInput;
    }) => (await api.post<ProductWriteResult>(`${BASE}/products/${key}/egress`, { version, reason, ...egress })).data
  );
}

export function useClearProductEgress() {
  return useStatusMutation(
    async ({ key, version, reason }: { key: string; version: number; reason: string }) =>
      (await api.delete<ProductWriteResult>(`${BASE}/products/${key}/egress`, { data: { version, reason } })).data
  );
}

/** True for the 400 a publish or edit answers while the product still needs egress from a full admin. */
export function isEgressRequired(error: unknown): boolean {
  if (!isAxiosError(error) || error.response?.status !== 400) return false;
  return (error.response.data as { code?: unknown } | undefined)?.code === 'status_product_egress_required';
}

export function usePublishStatusNow() {
  return useStatusMutation(async () => (await api.post<PublishOutcome>(`${BASE}/publish`)).data);
}

export type RunChecksOutcome = {
  ran: true;
  probesRun: number;
  impairmentCount: number;
  published: boolean;
  publishError: 'busy' | 'failed' | 'skipped' | null;
  seq: number | null;
  warningCount: number;
};

/** Runs the probes once and publishes; the route only accepts it where statusTickMode is manual. */
export function useRunStatusChecks() {
  return useStatusMutation(async () => (await api.post<RunChecksOutcome>(`${BASE}/run-checks`)).data);
}

/** The notice a run that finished leaves: whether the public page updated, and why not. */
export function runChecksNotice(result: Pick<RunChecksOutcome, 'probesRun' | 'published' | 'publishError'>): string {
  const probes = `${result.probesRun} ${result.probesRun === 1 ? 'probe' : 'probes'}`;
  if (result.published) return `Checks ran: ${probes}, page published.`;
  if (result.publishError === 'skipped') {
    return `Checks ran: ${probes}, but the public page did not update because the app URL is not an http(s) address.`;
  }
  const why = result.publishError === 'busy' ? 'another publish was running' : 'the publish failed';
  return `Checks ran: ${probes}, but the public page did not update (${why}). Use Publish now.`;
}

/** The admin-facing reason a run-checks request was refused or failed, or null for any other error. */
export function runChecksRefusal(error: unknown): string | null {
  if (!isAxiosError(error)) return null;
  const status = error.response?.status;
  const data = error.response?.data as { reason?: unknown; retryAfterSeconds?: unknown } | undefined;
  const header = Number(error.response?.headers?.['retry-after']);
  const seconds =
    Number.isFinite(header) && header > 0
      ? header
      : typeof data?.retryAfterSeconds === 'number'
        ? data.retryAfterSeconds
        : null;
  const retry = `try again${seconds ? ` in ${seconds}s` : ' shortly'}`;
  if (status === 429) {
    // The route's rate limiter answers 429 with no reason; only the tick's own refusals carry busy/cooldown.
    if (data?.reason === 'busy' || data?.reason === 'cooldown')
      return `A run is in progress or just finished; ${retry}.`;
    return `Too many run requests; ${retry}.`;
  }
  if (status === 409) {
    return data?.reason === 'disabled'
      ? 'The status page is disabled, so no checks ran.'
      : 'Checks run on a schedule here, so a manual run is not available.';
  }
  if (status === 500 && data?.reason === 'run_failed') {
    return `The check run failed before it finished, so the public page may not have updated; ${retry}.`;
  }
  return null;
}

export type TextWarning = { code: string; message: string };

/** The text-policy warnings a 400 `status_text_warnings` names; acknowledging them lets the write through. */
export function getTextWarnings(error: unknown): TextWarning[] | null {
  if (!isAxiosError(error) || error.response?.status !== 400) return null;
  const data = error.response.data as { code?: unknown; warnings?: unknown } | undefined;
  if (data?.code !== 'status_text_warnings' || !Array.isArray(data.warnings)) return null;
  return data.warnings.filter(
    (w): w is TextWarning => typeof w === 'object' && w !== null && typeof (w as TextWarning).code === 'string'
  );
}

/** True for the 409 a write answers when the record changed since it was loaded. */
export const isStaleVersion = (error: unknown): boolean => isAxiosError(error) && error.response?.status === 409;

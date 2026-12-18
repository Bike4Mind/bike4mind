/** Shapes for the optional Atlas section of the database view. Kept free of runtime imports so databaseView.ts stays light. */

export type AtlasState =
  'not_configured' | 'pending' | 'ok' | 'access_denied' | 'rate_limited' | 'cluster_not_found' | 'unavailable';

export interface AtlasSection<T> {
  value: T | null;
  error?: string;
}

export interface AtlasCluster {
  name: string;
  state: string | null;
  paused: boolean;
  version: string | null;
  tier: string | null;
  clusterType: string | null;
}

export type AtlasMemberRole = 'primary' | 'secondary' | 'arbiter' | 'router' | 'config' | 'standalone' | 'other';

export interface AtlasMember {
  host: string;
  role: AtlasMemberRole;
  version: string | null;
}

export type AtlasMetricKey = 'cpu' | 'connections' | 'queries' | 'memory';

export interface AtlasMetric {
  key: AtlasMetricKey;
  label: string;
  value: number | null;
  units: string | null;
  /** ISO timestamp of the data point. */
  at: string | null;
}

export interface AtlasAlert {
  id: string;
  eventType: string;
  metric: string | null;
  /** ISO timestamp. */
  createdAt: string | null;
}

export interface AtlasBackup {
  /** ISO timestamp of the newest snapshot. */
  latestAt: string | null;
  status: string | null;
  type: string | null;
}

/** Timestamps are ISO strings so the view round-trips through the shared cache unchanged. */
export interface AtlasView {
  state: AtlasState;
  fetchedAt: string | null;
  /** True when a cached view older than the refresh interval is served. */
  stale: boolean;
  detail?: string;
  cluster: AtlasCluster | null;
  members: AtlasMember[];
  metrics: AtlasSection<AtlasMetric[]>;
  alerts: AtlasSection<AtlasAlert[]>;
  backup: AtlasSection<AtlasBackup>;
  /** Preview stage databases on the same cluster; null where they are not looked up (production). */
  previewDatabases: AtlasSection<string[]> | null;
}

export function emptyAtlasView(state: AtlasState, detail?: string): AtlasView {
  return {
    state,
    fetchedAt: null,
    stale: false,
    ...(detail ? { detail } : {}),
    cluster: null,
    members: [],
    metrics: { value: null },
    alerts: { value: null },
    backup: { value: null },
    previewDatabases: null,
  };
}

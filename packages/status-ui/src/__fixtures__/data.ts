import { vi } from 'vitest';
import type {
  PublicBreakglass,
  PublicEcosystemIndex,
  PublicEcosystemProduct,
  PublicExternal,
  PublicIncidentDetail,
  PublicIncidentHead,
  PublicIncidentIndexRow,
  PublicIncidentsIndex,
  PublicSummary,
  PublicUptime,
} from '@bike4mind/common/status';
import type { FileResponse, StatusDataSource } from '../dataSource';

export const NOW = new Date('2026-11-23T19:40:07Z');

export const iso = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, 'Z');
export const minutesAgo = (minutes: number): string => iso(new Date(NOW.getTime() - minutes * 60_000));
export const minutesFromNow = (minutes: number): string => iso(new Date(NOW.getTime() + minutes * 60_000));

type Component = PublicSummary['components'][number];

export const component = (overrides: Partial<Component> = {}): Component => ({
  slug: 'chat',
  name: 'Chat and AI responses',
  group: 'platform',
  order: 2,
  description: null,
  state: 'operational',
  baseState: 'operational',
  monitoring: 'probed',
  autoDetected: false,
  externallyMonitored: true,
  maintenance: null,
  children: [],
  vendor: null,
  ...overrides,
});

export const head = (overrides: Partial<PublicIncidentHead> = {}): PublicIncidentHead => ({
  id: 'k3v9q2m7xa',
  kind: 'incident',
  title: 'Chat responses are slow',
  status: 'identified',
  impact: 'major',
  components: [{ slug: 'chat', impact: 'partial_outage' }],
  startedAt: minutesAgo(30),
  resolvedAt: null,
  scheduledStartAt: null,
  scheduledEndAt: null,
  completedEarlyAt: null,
  updatedAt: minutesAgo(10),
  updateCount: 1,
  latestUpdates: [
    { id: 'u_one', at: minutesAgo(10), status: 'identified', body: 'Working on it.', edited: false, truncated: false },
  ],
  ...overrides,
});

export const summary = (overrides: Partial<PublicSummary> = {}): PublicSummary => ({
  schemaVersion: 1,
  seq: 48211,
  generatedAt: minutesAgo(1),
  probesAsOf: minutesAgo(1),
  probesTrigger: 'scheduled',
  staleAfterSeconds: 240,
  hardStaleAfterSeconds: 900,
  breakglassAppliedSeq: 12,
  externalIgnoredUntil: null,
  page: {
    title: 'Example Status',
    appUrl: 'https://app.example.com',
    linkHosts: ['app.example.com', 'status.vendor.example.com'],
    supportEmail: null,
  },
  overall: { state: 'operational', notice: null },
  groups: [{ slug: 'platform', name: 'Platform', order: 0 }],
  components: [component()],
  activeIncidents: [],
  upcomingMaintenance: [],
  moreActiveIncidents: 0,
  ...overrides,
});

export const uptimeFile = (
  days: PublicUptime['components'][number]['days'],
  slug = 'chat',
  uptime: number | null = 0.9995
): PublicUptime => ({
  schemaVersion: 1,
  generatedAt: minutesAgo(1),
  from: '2026-08-26',
  to: '2026-11-23',
  components: [{ slug, uptime, days }],
});

export const okDays = (count = 90): PublicUptime['components'][number]['days'] =>
  Array.from({ length: count }, () => ['o', 10000, 0, 0] as [string, number, number, number]) as never;

export const indexRow = (overrides: Partial<PublicIncidentIndexRow> = {}): PublicIncidentIndexRow => {
  const { latestUpdates: _ignored, ...scalars } = head({ status: 'resolved', resolvedAt: minutesAgo(5) });
  return { ...scalars, ...overrides };
};

export const incidentsIndex = (incidents: PublicIncidentIndexRow[] = []): PublicIncidentsIndex => ({
  schemaVersion: 1,
  seq: 48211,
  generatedAt: minutesAgo(1),
  windowDays: 90,
  incidents,
});

export const external = (overrides: Partial<PublicExternal> = {}): PublicExternal => ({
  schemaVersion: 1,
  seq: 90412,
  state: 'up',
  since: minutesAgo(60),
  checkedAt: minutesAgo(0.5),
  ...overrides,
});

export const breakglass = (
  entries: PublicBreakglass['entries'] = [],
  overrides: Partial<PublicBreakglass> = {}
): PublicBreakglass => ({
  schemaVersion: 1,
  seq: 13,
  updatedAt: minutesAgo(1),
  entries,
  externalOverride: null,
  ...overrides,
});

export const detail = (overrides: Partial<PublicIncidentDetail['incident']> = {}): PublicIncidentDetail => {
  const { latestUpdates: _ignored, ...scalars } = head({
    status: 'resolved',
    resolvedAt: minutesAgo(5),
    updateCount: 2,
  });
  return {
    schemaVersion: 1,
    generatedAt: minutesAgo(1),
    incident: {
      ...scalars,
      updates: [
        { id: 'u_two', at: minutesAgo(5), status: 'resolved', body: 'Fixed.', edited: false, truncated: false },
        {
          id: 'u_one',
          at: minutesAgo(25),
          status: 'identified',
          body: 'Working on it.',
          edited: true,
          truncated: false,
        },
      ],
      ...overrides,
    },
    postmortem: null,
  };
};

export const ecosystemIndex = (products: PublicEcosystemIndex['products'] = []): PublicEcosystemIndex => ({
  schemaVersion: 1,
  seq: 48211,
  generatedAt: minutesAgo(1),
  staleAfterSeconds: 240,
  hardStaleAfterSeconds: 900,
  products,
});

export const ecosystemRow = (
  overrides: Partial<PublicEcosystemIndex['products'][number]> = {}
): PublicEcosystemIndex['products'][number] => ({
  slug: 'example-app',
  name: 'Example App',
  order: 0,
  state: 'operational',
  url: 'https://app.example.com',
  siteCount: 2,
  ...overrides,
});

export const ecosystemProduct = (
  overrides: Partial<PublicEcosystemProduct['product']> = {}
): PublicEcosystemProduct => ({
  schemaVersion: 1,
  seq: 48211,
  generatedAt: minutesAgo(1),
  staleAfterSeconds: 240,
  hardStaleAfterSeconds: 900,
  product: {
    slug: 'example-app',
    name: 'Example App',
    description: 'A companion app.',
    url: 'https://app.example.com',
    order: 0,
    state: 'operational',
    dependsOn: ['chat'],
    sites: [
      { slug: 'web', name: 'Web app', url: 'https://app.example.com/web', order: 0, state: 'operational' },
      { slug: 'docs-site', name: 'Docs', url: 'https://docs.other.example.org/', order: 1, state: 'degraded' },
    ],
    checks: [],
    ...overrides,
  },
});

export type FakeFiles = Record<string, unknown | { status: number; body?: string } | null>;

/** A data source over canned bodies. A missing path answers 404; null simulates a network failure. */
export function fakeSource(files: FakeFiles, options: { hosted?: boolean } = {}) {
  const calls: string[] = [];
  const current: FakeFiles = { ...files };
  const source: StatusDataSource = {
    hosted: options.hosted ?? false,
    fileUrl: path => `/api/status/${path}`,
    fetchFile: vi.fn(async (path: string): Promise<FileResponse | null> => {
      calls.push(path);
      if (!options.hosted && (path === 'breakglass.json' || path === 'external.json')) return null;
      const entry = current[path];
      if (entry === null) return null;
      if (entry === undefined) return { status: 404, body: '', serverNow: NOW.getTime() };
      if (
        typeof entry === 'object' &&
        'status' in (entry as object) &&
        typeof (entry as { status: unknown }).status === 'number'
      ) {
        const raw = entry as { status: number; body?: string };
        return { status: raw.status, body: raw.body ?? '', serverNow: NOW.getTime() };
      }
      return { status: 200, body: JSON.stringify(entry), serverNow: NOW.getTime() };
    }),
  };
  return { source, calls, set: (path: string, value: unknown) => void (current[path] = value) };
}

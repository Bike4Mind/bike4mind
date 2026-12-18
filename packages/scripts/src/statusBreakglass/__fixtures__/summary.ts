import type { PublicSummary } from '@bike4mind/common/status';

/** Probes last ran an hour before nowMs, so the page treats it as an outage that began then. */
export function makeSummary(
  nowMs: number,
  overrides: Partial<PublicSummary> = {},
  probesAgeMs = 60 * 60_000
): PublicSummary {
  const at = new Date(nowMs - probesAgeMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const component = (slug: string, order: number) => ({
    slug,
    name: slug,
    group: 'platform',
    order,
    description: null,
    state: 'operational' as const,
    baseState: 'operational' as const,
    monitoring: 'probed' as const,
    autoDetected: false,
    externallyMonitored: false,
    maintenance: null,
    children: [],
    vendor: null,
  });
  return {
    schemaVersion: 1,
    seq: 100,
    generatedAt: at,
    probesAsOf: at,
    probesTrigger: 'scheduled',
    staleAfterSeconds: 240,
    hardStaleAfterSeconds: 900,
    breakglassAppliedSeq: 0,
    externalIgnoredUntil: null,
    page: {
      title: 'Example Status',
      appUrl: 'https://app.example.com',
      linkHosts: ['app.example.com'],
      supportEmail: null,
    },
    overall: { state: 'operational', notice: null },
    groups: [{ slug: 'platform', name: 'Platform', order: 0 }],
    components: [component('chat', 0), component('files', 1)],
    activeIncidents: [],
    upcomingMaintenance: [],
    moreActiveIncidents: 0,
    ...overrides,
  } as PublicSummary;
}

import { createMocks, type RequestMethod } from 'node-mocks-http';
import type { NextApiRequest, NextApiResponse } from 'next';

export const APP_URL = 'https://app.example.com';
export const INCIDENT_ID = 'k3v9q2m7xa';
const AT = '2026-11-23T19:40:00Z';

const incidentScalars = {
  id: INCIDENT_ID,
  kind: 'incident',
  title: 'Chat responses are slow',
  status: 'resolved',
  impact: 'major',
  components: [{ slug: 'chat', impact: 'partial_outage' }],
  startedAt: '2026-11-23T19:00:00Z',
  resolvedAt: AT,
  scheduledStartAt: null,
  scheduledEndAt: null,
  completedEarlyAt: null,
  updatedAt: AT,
  updateCount: 1,
};

const update = { id: 'u_one', at: AT, status: 'resolved', body: 'Fixed.', edited: false, truncated: false };

export const summaryBody = () => ({
  schemaVersion: 1,
  seq: 1,
  generatedAt: AT,
  probesAsOf: AT,
  probesTrigger: 'scheduled',
  staleAfterSeconds: 240,
  hardStaleAfterSeconds: 900,
  breakglassAppliedSeq: 0,
  externalIgnoredUntil: null,
  page: { title: 'Example Status', appUrl: APP_URL, linkHosts: ['app.example.com'], supportEmail: null },
  overall: { state: 'operational', notice: null },
  groups: [{ slug: 'platform', name: 'Platform', order: 0 }],
  components: [
    {
      slug: 'chat',
      name: 'Chat and AI responses',
      group: 'platform',
      order: 2,
      description: null,
      state: 'operational',
      baseState: 'operational',
      monitoring: 'probed',
      autoDetected: false,
      externallyMonitored: false,
      maintenance: null,
      children: [],
      vendor: null,
    },
  ],
  activeIncidents: [],
  upcomingMaintenance: [],
  moreActiveIncidents: 0,
});

export const incidentsBody = () => ({
  schemaVersion: 1,
  seq: 1,
  generatedAt: AT,
  windowDays: 90,
  incidents: [incidentScalars],
});

export const stored = (): Record<string, unknown> => ({
  'summary.json': summaryBody(),
  'status.json': {
    page: { name: 'Example Status', url: `${APP_URL}/status`, updated_at: AT },
    status: { indicator: 'none', description: 'All systems operational' },
  },
  'incidents.json': incidentsBody(),
  'uptime.json': {
    schemaVersion: 1,
    generatedAt: AT,
    from: '2026-11-22',
    to: '2026-11-23',
    components: [{ slug: 'chat', uptime: 1, days: [['o', 10000, 0, 0]] }],
  },
  [`incidents/${INCIDENT_ID}.json`]: {
    schemaVersion: 1,
    generatedAt: AT,
    incident: { ...incidentScalars, updates: [update] },
    postmortem: null,
  },
  'archive/2025.json': { schemaVersion: 1, year: 2025, incidents: [incidentScalars] },
});

/** Every public file name the route serves, with the key it is stored under. */
export const ALLOWED_NAMES: [name: string, key: string | null][] = [
  ['summary.json', 'summary.json'],
  ['status.json', 'status.json'],
  ['incidents.json', 'incidents.json'],
  ['uptime.json', 'uptime.json'],
  [`incident-${INCIDENT_ID}.json`, `incidents/${INCIDENT_ID}.json`],
  ['archive-2025.json', 'archive/2025.json'],
  ['feed.atom', null],
  ['feed.rss', null],
];

export interface Reply {
  status: number;
  headers: Record<string, unknown>;
  text: string;
  json: () => Record<string, unknown>;
}

export async function call(
  handler: (req: NextApiRequest, res: NextApiResponse) => unknown,
  file: string | string[] | undefined,
  options: { method?: RequestMethod; headers?: Record<string, string> } = {}
): Promise<Reply> {
  const { req, res } = createMocks<NextApiRequest, NextApiResponse>({
    method: options.method ?? 'GET',
    query: file === undefined ? {} : { file },
    headers: options.headers,
  });
  await handler(req, res);
  return {
    status: res._getStatusCode(),
    headers: res.getHeaders(),
    text: res._getData() as string,
    json: () => JSON.parse(res._getData()) as Record<string, unknown>,
  };
}

export const snapshotDoc = (key: string, body: unknown, etag = `etag-${key}`) => ({
  key,
  body: JSON.stringify(body),
  etag,
});

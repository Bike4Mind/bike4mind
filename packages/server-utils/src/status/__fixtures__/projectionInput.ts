import type {
  DisplayState,
  ProjectionInput,
  StatusComponentDoc,
  StatusComponentRuntime,
  StatusIncidentDoc,
} from '@bike4mind/common/status';
import { CORE_GROUPS } from '../derive';
import type { StatusPageConfig } from '../snapshot';

export const NOW = new Date('2026-03-10T12:00:00Z');

export const PAGE: StatusPageConfig = {
  title: 'Status',
  appUrl: 'https://app.example.com',
  statusPageUrl: 'https://status.example.com',
  linkHosts: [],
  supportEmail: null,
};

export const componentDoc = (key: string, extra: Partial<StatusComponentDoc> = {}): StatusComponentDoc => ({
  key,
  publicSlug: key,
  source: 'core',
  name: `Component ${key}`,
  group: 'platform',
  order: 100,
  visibility: 'public',
  monitoring: 'probed',
  externallyMonitored: false,
  probeKeys: [`${key}.check`],
  createdAt: NOW,
  updatedAt: NOW,
  ...extra,
});

export const runtimeOf = (
  key: string,
  state: DisplayState = 'operational',
  extra: Partial<StatusComponentDoc> = {}
): StatusComponentRuntime => ({
  component: componentDoc(key, extra),
  automaticState: state,
  activePin: null,
  suppressed: false,
});

export const incidentDoc = (extra: Partial<StatusIncidentDoc> = {}): StatusIncidentDoc => ({
  publicId: 'abcdefghij',
  kind: 'incident',
  published: true,
  firstPublishedAt: NOW,
  source: 'admin',
  classification: 'standard',
  title: 'Investigating web app issues',
  status: 'investigating',
  impact: 'minor',
  components: [{ componentKey: 'web-app', impact: 'partial_outage' }],
  startedAt: NOW,
  updates: [
    {
      updateId: 'u_first',
      at: NOW,
      status: 'investigating',
      body: 'We are looking into it.',
      authorId: 'admin-1',
      editHistory: [],
    },
  ],
  internalNotes: [],
  version: 1,
  createdBy: 'admin-1',
  createdAt: NOW,
  updatedAt: NOW,
  ...extra,
});

export const projectionInput = (extra: Partial<ProjectionInput> = {}): ProjectionInput => ({
  now: NOW,
  seq: 7,
  probesAsOf: NOW,
  probesTrigger: 'scheduled',
  breakglassAppliedSeq: 0,
  externalIgnoredUntil: null,
  page: { title: PAGE.title, appUrl: PAGE.appUrl, linkHosts: PAGE.linkHosts, supportEmail: null },
  notice: null,
  groups: CORE_GROUPS,
  components: [runtimeOf('web-app')],
  incidents: [],
  uptime: [],
  ...extra,
});

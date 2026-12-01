const page = { id: 'page-1', name: 'Example', url: 'https://status.example.test' };

export const statuspage = {
  none: { page, status: { indicator: 'none', description: 'All Systems Operational' }, components: [] },
  minor: { page, status: { indicator: 'minor', description: 'Minor Service Outage' }, components: [] },
  major: { page, status: { indicator: 'major', description: 'Partial System Outage' }, components: [] },
  critical: { page, status: { indicator: 'critical', description: 'Major System Outage' }, components: [] },
  missingIndicator: { page, status: { description: 'All Systems Operational' }, components: [] },
  unrecognisedIndicator: { page, status: { indicator: 'maintenance' } },
  noStatus: { page },
};

export const slack = {
  ok: { status: 'ok', date_created: '2026-01-01T00:00:00-08:00', active_incidents: [] },
  incident: { status: 'active', active_incidents: [{ id: 1, type: 'incident', title: 'Example' }] },
  outage: {
    status: 'active',
    active_incidents: [
      { id: 2, type: 'outage' },
      { id: 3, type: 'notice' },
    ],
  },
  noticeOnly: { status: 'active', active_incidents: [{ id: 4, type: 'notice' }] },
  activeWithoutDetail: { status: 'active', active_incidents: [] },
  missingStatus: { active_incidents: [] },
  missingIncidents: { status: 'ok' },
};

const product = (title: string) => ({ title, id: title.toLowerCase().replace(/\s+/g, '-') });

export const googleCloud = {
  empty: [],
  resolved: [
    {
      id: 'a',
      end: '2026-01-01T02:00:00+00:00',
      status_impact: 'SERVICE_OUTAGE',
      affected_products: [product('Product A')],
    },
  ],
  ongoingDisruption: [
    {
      id: 'b',
      begin: '2026-01-01T00:00:00+00:00',
      status_impact: 'SERVICE_DISRUPTION',
      affected_products: [product('Product A')],
    },
  ],
  ongoingOutage: [
    {
      id: 'c',
      begin: '2026-01-01T00:00:00+00:00',
      status_impact: 'SERVICE_OUTAGE',
      affected_products: [product('Product B')],
    },
    {
      id: 'd',
      begin: '2026-01-01T00:00:00+00:00',
      status_impact: 'SERVICE_DISRUPTION',
      affected_products: [product('Product A')],
    },
  ],
  informationOnly: [
    {
      id: 'e',
      begin: '2026-01-01T00:00:00+00:00',
      status_impact: 'SERVICE_INFORMATION',
      affected_products: [product('Product A')],
    },
  ],
};

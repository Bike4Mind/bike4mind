import type { Metadata } from 'next';
import { isHttpOrHttpsUrl, type PublicIncidentDetail, type PublicSummary } from '@bike4mind/common/status';

type Incident = PublicIncidentDetail['incident'];

export interface IncidentPreviewSource {
  incident: Incident;
  page: Pick<PublicSummary['page'], 'title' | 'appUrl'>;
  /** Component slug to display name, children included. */
  componentNames: ReadonlyMap<string, string>;
}

// Mirrors the labels in packages/status-ui/src/components/Incidents.tsx.
const STATUS_LABEL: Record<Incident['status'], string> = {
  investigating: 'Investigating',
  identified: 'Identified',
  monitoring: 'Monitoring',
  resolved: 'Resolved',
  scheduled: 'Scheduled',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

const IMPACT_LABEL: Record<Incident['impact'], string> = {
  none: 'No impact',
  minor: 'Minor impact',
  major: 'Major impact',
  critical: 'Critical impact',
};

const MAX_DESCRIPTION_LEN = 200;

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 3).trimEnd()}...`;
}

/** Link-preview tags for one incident permalink. Next escapes every value it writes into the head. */
export function incidentPreviewMetadata({ incident, page, componentNames }: IncidentPreviewSource): Metadata {
  const latest = [...incident.updates].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))[0];
  const affected = incident.components
    .map(row => componentNames.get(row.slug))
    .filter((name): name is string => Boolean(name));
  const sentences = [
    STATUS_LABEL[incident.status],
    incident.kind === 'incident' && incident.impact !== 'none' ? IMPACT_LABEL[incident.impact] : '',
    affected.length > 0 ? `Affected: ${affected.join(', ')}` : '',
  ].filter(Boolean);
  const latestBody = latest?.body.replace(/\s+/g, ' ').trim() ?? '';
  const description = truncate([`${sentences.join('. ')}.`, latestBody].filter(Boolean).join(' '), MAX_DESCRIPTION_LEN);

  const appUrl = isHttpOrHttpsUrl(page.appUrl) ? page.appUrl.replace(/\/+$/, '') : null;
  const url = appUrl ? `${appUrl}/status/incidents/${incident.id}` : undefined;

  return {
    description,
    openGraph: { type: 'article', title: incident.title, description, siteName: page.title, ...(url ? { url } : {}) },
    twitter: { card: 'summary', title: incident.title, description },
    ...(url ? { alternates: { canonical: url } } : {}),
  };
}

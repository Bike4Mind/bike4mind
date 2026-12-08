import type { MergedIncident, PublicIncidentIndexRow } from '@bike4mind/common/status';
import { addUtcDays, formatUtcDay, formatWithUtc, pluralize, utcDay } from '../format';
import { StatusLink } from './Link';
import { Markdown } from './Markdown';

export const INCIDENT_STATUS_LABEL: Record<PublicIncidentIndexRow['status'], string> = {
  investigating: 'Investigating',
  identified: 'Identified',
  monitoring: 'Monitoring',
  resolved: 'Resolved',
  scheduled: 'Scheduled',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

export const IMPACT_LABEL: Record<PublicIncidentIndexRow['impact'], string> = {
  none: 'No impact',
  minor: 'Minor impact',
  major: 'Major impact',
  critical: 'Critical impact',
};

export interface TextPolicy {
  linkHosts: readonly string[];
  supportEmail?: string | null;
}

export function IncidentBadges({ incident }: { incident: Pick<PublicIncidentIndexRow, 'kind' | 'status' | 'impact'> }) {
  return (
    <span className="su-badges">
      {incident.kind === 'maintenance' ? (
        <span className="su-badge" data-kind="maintenance">
          Maintenance
        </span>
      ) : (
        <span className="su-badge" data-impact={incident.impact}>
          {IMPACT_LABEL[incident.impact]}
        </span>
      )}
      <span className="su-badge" data-status={incident.status}>
        {INCIDENT_STATUS_LABEL[incident.status]}
      </span>
    </span>
  );
}

export function affectedNames(
  incident: Pick<PublicIncidentIndexRow, 'components'>,
  names: ReadonlyMap<string, string>
): string[] {
  return incident.components.map(component => names.get(component.slug) ?? component.slug);
}

export function IncidentCard({
  incident,
  names,
  policy,
}: {
  incident: MergedIncident;
  names: ReadonlyMap<string, string>;
  policy: TextPolicy;
}) {
  const latest = incident.updates[0];
  const affected = affectedNames(incident, names);
  return (
    <article className="su-card" data-impact={incident.impact} aria-labelledby={`su-inc-${incident.id}`}>
      <h3 id={`su-inc-${incident.id}`} className="su-card-title">
        <StatusLink route={{ name: 'incident', id: incident.id }}>{incident.title}</StatusLink>
      </h3>
      <IncidentBadges incident={incident} />
      {incident.kind === 'maintenance' && incident.scheduledStartAt && (
        <p className="su-muted">
          Scheduled {formatWithUtc(incident.scheduledStartAt)}
          {incident.scheduledEndAt ? ` to ${formatWithUtc(incident.scheduledEndAt)}` : ''}
        </p>
      )}
      {latest && (
        <div className="su-latest">
          <Markdown source={latest.body} {...policy} />
          <p className="su-muted">
            <time dateTime={latest.at}>{formatWithUtc(latest.at)}</time>
          </p>
        </div>
      )}
      {affected.length > 0 && <p className="su-muted">Affected: {affected.join(', ')}</p>}
    </article>
  );
}

export const PAST_INCIDENT_DAYS = 14;

/** Resolved incidents of the last 14 UTC days, one group per day so they line up with the bars. */
export function PastIncidents({
  incidents,
  now,
  historyAvailable,
}: {
  incidents: readonly MergedIncident[];
  now: number;
  historyAvailable: boolean;
}) {
  const today = new Date(now).toISOString().slice(0, 10);
  const days = Array.from({ length: PAST_INCIDENT_DAYS }, (_, index) => addUtcDays(today, -index));
  const past = incidents.filter(incident => !incident.active && incident.kind === 'incident');
  return (
    <section aria-labelledby="su-past-title" className="su-section">
      <h2 id="su-past-title">Past incidents</h2>
      {!historyAvailable && <p className="su-muted">Incident history is unavailable right now.</p>}
      {historyAvailable &&
        days.map(day => {
          const rows = past.filter(incident => utcDay(incident.startedAt) === day);
          return (
            <div key={day} className="su-day">
              <h3 className="su-day-title">{formatUtcDay(day)}</h3>
              {rows.length === 0 ? (
                <p className="su-muted">No incidents reported.</p>
              ) : (
                <ul className="su-list">
                  {rows.map(incident => (
                    <li key={incident.id}>
                      <StatusLink route={{ name: 'incident', id: incident.id }}>{incident.title}</StatusLink>{' '}
                      <IncidentBadges incident={incident} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      <p>
        <StatusLink route={{ name: 'history' }}>Incident history</StatusLink>
      </p>
    </section>
  );
}

export function MoreActive({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <p className="su-muted">{`${pluralize(count, 'more active incident')} not shown. See the incident history.`}</p>
  );
}

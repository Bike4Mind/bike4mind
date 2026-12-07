import { classifyLink, PUBLIC_INCIDENT_ID_PATTERN } from '@bike4mind/common/status';
import type { StatusDataSource } from '../dataSource';
import { formatWithUtc } from '../format';
import { affectedNames, IncidentBadges, INCIDENT_STATUS_LABEL, type TextPolicy } from './Incidents';
import { StatusLink } from './Link';
import { Markdown } from './Markdown';
import { useFile } from './useFile';

export function NotFound({ what }: { what: string }) {
  return (
    <section className="su-section">
      <h2>{what} not found</h2>
      <p>
        <StatusLink route={{ name: 'overview' }}>Back to current status</StatusLink>
      </p>
    </section>
  );
}

const DETAIL_POLL_MS = 60_000;

export function IncidentPage({
  source,
  id,
  names,
  policy,
  permalinkBase,
}: {
  source: StatusDataSource;
  id: string;
  names: ReadonlyMap<string, string>;
  policy: TextPolicy;
  /** Where permalinks live, without a trailing slash. */
  permalinkBase: string;
}) {
  const valid = PUBLIC_INCIDENT_ID_PATTERN.test(id);
  const file = useFile(source, 'incident', valid ? `incidents/${id}.json` : null, DETAIL_POLL_MS);

  if (file.status === 'loading') return <p className="su-muted">Loading incident</p>;
  if (file.status === 'missing') return <NotFound what="Incident" />;
  if (file.status === 'error') {
    return (
      <section className="su-section">
        <h2>Incident data unavailable</h2>
        <p>The incident could not be loaded. Try again shortly.</p>
      </section>
    );
  }

  const { incident, postmortem } = file.data;
  const updates = [...incident.updates].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const affected = affectedNames(incident, names);
  const postmortemLink = postmortem?.url ? classifyLink(postmortem.url, policy) : null;
  return (
    <article className="su-section su-incident">
      <p>
        <StatusLink route={{ name: 'overview' }}>Current status</StatusLink>
        {' / '}
        <StatusLink route={{ name: 'history' }}>History</StatusLink>
      </p>
      <h2>{incident.title}</h2>
      <IncidentBadges incident={incident} />
      <p className="su-muted">
        Started <time dateTime={incident.startedAt}>{formatWithUtc(incident.startedAt)}</time>
        {incident.resolvedAt && (
          <>
            {'. Resolved '}
            <time dateTime={incident.resolvedAt}>{formatWithUtc(incident.resolvedAt)}</time>
          </>
        )}
      </p>
      {affected.length > 0 && <p className="su-muted">Affected: {affected.join(', ')}</p>}
      <p className="su-muted">
        Permalink:{' '}
        <a href={`${permalinkBase}/incidents/${incident.id}`}>{`${permalinkBase}/incidents/${incident.id}`}</a>
      </p>
      <ol className="su-timeline">
        {updates.map(update => (
          <li key={update.id}>
            <p>
              <strong>{INCIDENT_STATUS_LABEL[update.status]}</strong>{' '}
              <time dateTime={update.at}>{formatWithUtc(update.at)}</time>
              {update.edited ? ' (edited)' : ''}
            </p>
            <Markdown source={update.body} {...policy} />
          </li>
        ))}
      </ol>
      {postmortem && (postmortem.body || postmortem.url) && (
        <section aria-labelledby="su-postmortem">
          <h3 id="su-postmortem">Postmortem</h3>
          {postmortem.body && <Markdown source={postmortem.body} {...policy} />}
          {postmortemLink?.allowed && (
            <p>
              <a href={postmortemLink.href} rel="noopener noreferrer nofollow" target="_blank">
                Read the postmortem
              </a>
              <span className="su-host"> ({postmortemLink.host})</span>
            </p>
          )}
        </section>
      )}
    </article>
  );
}

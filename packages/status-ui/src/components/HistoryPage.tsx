import { useState } from 'react';
import type { PublicIncidentIndexRow, PublicIncidentsIndex } from '@bike4mind/common/status';
import type { StatusDataSource } from '../dataSource';
import { formatUtcDay, utcDay } from '../format';
import { IncidentBadges } from './Incidents';
import { StatusLink } from './Link';
import { useFile } from './useFile';

function IncidentRows({ rows }: { rows: readonly PublicIncidentIndexRow[] }) {
  if (rows.length === 0) return <p className="su-muted">No incidents recorded.</p>;
  return (
    <ul className="su-list">
      {[...rows]
        .sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))
        .map(row => (
          <li key={row.id}>
            <span className="su-muted">{formatUtcDay(utcDay(row.startedAt))}</span>{' '}
            <StatusLink route={{ name: 'incident', id: row.id }}>{row.title}</StatusLink>{' '}
            <IncidentBadges incident={row} />
          </li>
        ))}
    </ul>
  );
}

function ArchiveYear({ source, year }: { source: StatusDataSource; year: number }) {
  const file = useFile(source, 'archive', `archive/${year}.json`);
  if (file.status === 'loading') return <p className="su-muted">Loading</p>;
  if (file.status === 'error') return <p className="su-muted">Incidents for {year} are unavailable right now.</p>;
  return <IncidentRows rows={file.status === 'ok' ? file.data.incidents : []} />;
}

const ARCHIVE_YEARS = 3;

export function HistoryPage({
  source,
  index,
  now,
}: {
  source: StatusDataSource;
  index: PublicIncidentsIndex | null;
  now: number;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const thisYear = new Date(now).getUTCFullYear();
  const years = Array.from({ length: ARCHIVE_YEARS }, (_, offset) => thisYear - offset);
  return (
    <>
      <section className="su-section" aria-labelledby="su-history-title">
        <h2 id="su-history-title">Incidents in the last 90 days</h2>
        {index ? (
          <IncidentRows rows={index.incidents} />
        ) : (
          <p className="su-muted">Incident history is unavailable right now.</p>
        )}
        <p>
          <StatusLink route={{ name: 'overview' }}>Back to current status</StatusLink>
        </p>
      </section>
      <section className="su-section" aria-labelledby="su-older-title">
        <h2 id="su-older-title">Older incidents</h2>
        <ul className="su-list">
          {years.map(year => (
            <li key={year}>
              <button
                type="button"
                className="su-link-button"
                aria-expanded={open === year}
                onClick={() => setOpen(value => (value === year ? null : year))}
              >
                {year}
              </button>
              {open === year && <ArchiveYear source={source} year={year} />}
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

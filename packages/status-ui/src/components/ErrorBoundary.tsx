import { Component, type ReactNode } from 'react';
import type { PublicSummary } from '@bike4mind/common/status';
import { sharedStatusStore, type StatusDataSource } from '../dataSource';
import { formatWithUtc } from '../format';
import { STATE_LABEL } from './StatePill';

interface Props {
  source: StatusDataSource;
  children: ReactNode;
}

const NOT_CONFIRMED = 'Not confirmed (data out of date)';

/** If rendering throws, shows a plain list from the raw summary so the page is never blank. */
export class StatusErrorBoundary extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const { store } = sharedStatusStore(this.props.source);
    return <Fallback summary={store.getState().summary} now={store.serverNow()} />;
  }
}

function Fallback({ summary, now }: { summary: PublicSummary | null; now: number }) {
  // The page's own rule: past staleAfterSeconds the data is not current, so nothing reads as operational.
  const asOf = summary ? Date.parse(summary.probesAsOf) : Number.NaN;
  const stale = summary !== null && !(Number.isFinite(asOf) && (now - asOf) / 1000 <= summary.staleAfterSeconds);
  const label = (state: keyof typeof STATE_LABEL) =>
    stale && state === 'operational' ? NOT_CONFIRMED : STATE_LABEL[state];
  return (
    <div className="su-fallback" role="alert">
      <h1>{summary?.page.title ?? 'Status'}</h1>
      <p>The status page could not be displayed. The current data is listed below.</p>
      {summary ? (
        <>
          <p>{`As of ${formatWithUtc(summary.probesAsOf)}${stale ? ', which is out of date' : ''}`}</p>
          <p>{label(summary.overall.state)}</p>
          <ul>
            {summary.components.map(component => (
              <li key={component.slug}>{`${component.name}: ${label(component.state)}`}</li>
            ))}
          </ul>
          {summary.activeIncidents.length > 0 && (
            <ul>
              {summary.activeIncidents.map(incident => (
                <li key={incident.id}>{incident.title}</li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <p>Status data unavailable.</p>
      )}
    </div>
  );
}

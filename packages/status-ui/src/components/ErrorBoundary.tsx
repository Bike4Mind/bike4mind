import { Component, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { FUTURE_TOLERANCE_MS } from '@bike4mind/common/status';
import { sharedStatusStore, type StatusDataSource } from '../dataSource';
import { formatWithUtc } from '../format';
import { RECOMPUTE_MS } from '../useStatusData';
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
    return <Fallback source={this.props.source} />;
  }
}

function Fallback({ source }: { source: StatusDataSource }) {
  // The page that held the store has unmounted, so the fallback holds it: polling goes on, and the clock
  // tick recomputes staleness when no new data arrives.
  const { store, retain } = useMemo(() => sharedStatusStore(source), [source]);
  const { summary } = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const [, setTick] = useState(0);
  useEffect(() => {
    const release = retain();
    const timer = setInterval(() => setTick(value => value + 1), RECOMPUTE_MS);
    return () => {
      clearInterval(timer);
      release();
    };
  }, [retain]);
  const now = store.serverNow();
  // The page's own rule: past staleAfterSeconds the data is not current, so nothing reads as operational.
  const asOf = summary ? Date.parse(summary.probesAsOf) : Number.NaN;
  const ageMs = now - asOf;
  const stale = summary !== null && !(ageMs >= -FUTURE_TOLERANCE_MS && ageMs <= summary.staleAfterSeconds * 1000);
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

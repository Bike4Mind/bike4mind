import type { MergedStatus } from '@bike4mind/common/status';
import { formatWithUtc } from '../format';
import { StatePill } from './StatePill';

const STATE_HEADLINE = {
  operational: 'All systems operational',
  degraded: 'Some systems are degraded',
  partial_outage: 'Some systems are down',
  major_outage: 'Major outage',
  unknown: 'System status is unknown',
} as const;

export function headlineText(merged: MergedStatus): string {
  const { headline } = merged;
  if (headline.kind === 'unavailable') return headline.text;
  if (headline.kind === 'delayed')
    return `Live status delayed, last confirmed ${formatWithUtc(headline.lastConfirmedAt)}`;
  if (headline.kind === 'maintenance') return headline.text;
  return STATE_HEADLINE[headline.state];
}

/** The live region only changes text when the headline does, so polling never re-announces it. */
export function Headline({ merged }: { merged: MergedStatus }) {
  const text = headlineText(merged);
  const notes: string[] = [];
  if (merged.notice === 'offline') notes.push('The service is currently offline.');
  if (merged.hardStale)
    notes.push('Status checks have not reported for over 15 minutes, so component states are unknown.');
  if (merged.external?.state === 'down' && !merged.fresh) {
    notes.push('An independent check cannot reach the service.');
  }
  return (
    <section className="su-headline" data-kind={merged.headline.kind} data-state={merged.headline.state}>
      <div role="status" aria-live="polite" aria-atomic="true">
        <StatePill state={merged.headline.state} label={text} />
      </div>
      {notes.map(note => (
        <p key={note} className="su-note">
          {note}
        </p>
      ))}
    </section>
  );
}
